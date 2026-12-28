import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { CardActionRouter } from "../src/core/card-router.js";
import { LarkCliClient, type LarkCommandRunner } from "../src/core/lark-client.js";
import { AssistantStorage } from "../src/core/storage.js";
import { isAtAllOnly } from "../src/modules/inbox/filters.js";
import { InboxService, type SessionLauncher } from "../src/modules/inbox/service.js";

describe("Inbox module (poll, @all zero-token push, triage dispatch & card approval)", () => {
  const tempDirs: string[] = [];
  const stores: AssistantStorage[] = [];

  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("distinguishes @all broadcasts from direct @me mentions", () => {
    expect(
      isAtAllOnly({ content: "@所有人 今晚 8 点发版", mentions: [{ id: "all" }] }, "ou_me", "Me"),
    ).toBe(true);
    expect(
      isAtAllOnly(
        { content: "@所有人 @Me 帮忙看下", mentions: [{ id: "all" }, { id: "ou_me" }] },
        "ou_me",
        "Me",
      ),
    ).toBe(false);
  });

  it("filters read/replied messages, pushes @all with 0 tokens, and launches triage session for direct messages", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-inbox-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_app",
            identities: {
              user: { available: true, openId: "ou_me", userName: "Owner" },
              bot: { available: true },
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-search") && args.includes("p2p")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_read",
                  chat_id: "oc_p2p_1",
                  chat_type: "p2p",
                  sender: { id: "ou_a", name: "Alice", sender_type: "user" },
                  create_time: "2026-12-26T04:00:00Z",
                  content: "已读旧消息",
                },
                {
                  message_id: "om_direct",
                  chat_id: "oc_p2p_2",
                  chat_type: "p2p",
                  sender: { id: "ou_b", name: "Bob", sender_type: "user" },
                  create_time: "2026-12-26T04:01:00Z",
                  content: "麻烦帮看下这个 Gerrit PR #1234",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-search") && args.includes("--is-at-me")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_at_all",
                  chat_id: "oc_grp_1",
                  chat_type: "group",
                  chat_name: "Dept Group",
                  sender: { id: "ou_mgr", name: "Manager", sender_type: "user" },
                  create_time: "2026-12-26T04:02:00Z",
                  mentions: [{ id: "all" }],
                  content: "@所有人 明天上午 10 点例会",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-read-status")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                { message_id: "om_read", is_read: true },
                { message_id: "om_direct", is_read: false },
                { message_id: "om_at_all", is_read: false },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+chat-messages-list")) {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, data: { messages: [] } }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-send")) {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, data: { message_id: "om_bot_notice" } }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const inbox = new InboxService(storage, lark, cfgStore);

    const createAndPrompt = vi.fn<SessionLauncher["createAndPrompt"]>(async (p) => {
      const prompt = p.promptBuilder("ses_triage_1");
      expect(prompt).toContain("om_direct");
      expect(prompt).toContain("Gerrit PR #1234");
      expect(prompt).toContain("ses_triage_1");
      return { sessionId: "ses_triage_1" };
    });

    const cycle = await inbox.runPollCycle({ createAndPrompt });
    expect(cycle.atAllPushed).toBe(1);
    expect(cycle.sessionId).toBe("ses_triage_1");
    expect(createAndPrompt).toHaveBeenCalledTimes(1);
    expect(createAndPrompt.mock.calls[0]?.[0].agent).toBe("feishu-assistant");
    expect(createAndPrompt.mock.calls[0]?.[0].taskType).toBe("triage");
  });

  it("handles Card 2.0 approval send (with inline edit) and reject via CardActionRouter", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-card-flow-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const calls: string[][] = [];
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      calls.push(args);
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_app",
            identities: {
              user: { available: true, openId: "ou_me", userName: "Owner" },
              bot: { available: true },
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-reply")) {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, data: { message_id: "om_sent_99" } }),
          stderr: "",
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, data: { message_id: "om_card_1", external: false } }),
        stderr: "",
        timedOut: false,
      };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const inbox = new InboxService(storage, lark, cfgStore);
    const router = new CardActionRouter(storage, lark, { selfOpenId: "ou_me" });
    inbox.registerCardHandlers(router);

    const { draft } = await inbox.createAndPushDraft({
      messageId: "om_orig_1",
      chatId: "oc_chat_1",
      chatType: "p2p",
      chatName: "Bob",
      senderId: "ou_bob",
      senderName: "Bob",
      originalContent: "PR 好了吗？",
      analysis: "已看代码，无阻塞",
      replyText: "好了，已给 +2。",
      analysisSessionId: "ses_1",
    });

    const res = await router.handleRawEvent({
      event_id: "evt_send_1",
      operator_id: "ou_me",
      token: "tok_1",
      action_name: `send__${draft.draftId}`,
      action_value: JSON.stringify({ action: "draft:send", draft_id: draft.draftId }),
      form_value: JSON.stringify({ reply_text: "看完了，已给 +2，可以直接合入。" }),
    });

    expect(res.ok).toBe(true);
    const sentDraft = storage.getDraft(draft.draftId);
    expect(sentDraft?.status).toBe("sent");
    expect(sentDraft?.userEdited).toBe(true);
    expect(sentDraft?.replyText).toBe("看完了，已给 +2，可以直接合入。");
    const updatedDraftCardJson = JSON.stringify(res.updatedCard);
    expect(updatedDraftCardJson).toContain("PR 好了吗？");
    expect(updatedDraftCardJson).toContain("已看代码，无阻塞");
    expect(updatedDraftCardJson).toContain("green-50");
    expect(updatedDraftCardJson).toContain("已人工微调");
    expect(updatedDraftCardJson).toContain("看完了，已给 +2，可以直接合入。");
    expect(calls.some((a) => a.includes("+messages-reply") && a.includes("--as") && a.includes("user"))).toBe(true);
    expect(calls.some((a) => a.includes("/open-apis/interactive/v1/card/update"))).toBe(true);
  });

  it("applies cursorOverlapSeconds lookback to catch search-index delayed messages without duplicates", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-inbox-overlap-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const savedCursor = "2026-12-26T17:46:18.000Z";
    storage.setKv("poll_cursor_iso", savedCursor);

    const observedStartArgs: string[] = [];
    let pollRound = 0;
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_app",
            identities: {
              user: { available: true, openId: "ou_me", userName: "Owner" },
              bot: { available: true },
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-search")) {
        const startIdx = args.indexOf("--start");
        if (startIdx >= 0 && args[startIdx + 1]) {
          observedStartArgs.push(args[startIdx + 1]!);
        }
        if (args.includes("p2p")) {
          // Simulate Feishu search index lag: message created at 17:46:16 becomes searchable on round 1
          const messages = [
            {
              message_id: "om_delayed_1",
              chat_id: "oc_ext_1",
              chat_type: "p2p",
              sender: { id: "ou_ext", name: "External", sender_type: "user" },
              create_time: "2026-12-26T17:46:16.031Z",
              content: "在么？",
            },
          ];
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, data: { messages } }),
            stderr: "",
            timedOut: false,
          };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true, data: { messages: [] } }), stderr: "", timedOut: false };
      }
      if (args.includes("+messages-read-status")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { items: [{ message_id: "om_delayed_1", is_read: false }] },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+chat-messages-list")) {
        return { code: 0, stdout: JSON.stringify({ ok: true, data: { messages: [] } }), stderr: "", timedOut: false };
      }
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const inbox = new InboxService(storage, lark, cfgStore);

    pollRound += 1;
    const first = await inbox.pollInbox({ advanceCursor: true });
    expect(pollRound).toBe(1);
    // Default cursorOverlapSeconds is 180s -> 17:46:18Z - 180s = 17:43:18Z
    expect(first.cursorUsed).toBe("2026-12-26T17:43:18.000Z");
    expect(first.directMessages.map((m) => m.messageId)).toEqual(["om_delayed_1"]);
    expect(observedStartArgs.length).toBeGreaterThanOrEqual(2);

    // Next poll still overlaps the same window, but processed_messages deduplicates it cleanly
    const second = await inbox.pollInbox({ advanceCursor: true });
    expect(second.directMessages).toHaveLength(0);
    expect(second.skippedCounts.duplicate).toBe(1);
  });

  it("keeps poll cursor behind remaining backlog when truncated by maxMessagesPerPoll", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-inbox-backlog-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    cfgStore.update((cfg) => {
      cfg.modules.inbox.maxMessagesPerPoll = 1;
      cfg.modules.inbox.skipReadByMe = false;
      cfg.modules.inbox.skipRepliedByMe = false;
    });
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const originalCursor = "2026-12-26T17:00:00.000Z";
    storage.setKv("poll_cursor_iso", originalCursor);

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_app",
            identities: {
              user: { available: true, openId: "ou_me", userName: "Owner" },
              bot: { available: true },
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-search") && args.includes("p2p")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_backlog_1",
                  chat_id: "oc_1",
                  chat_type: "p2p",
                  sender: { id: "ou_a", name: "Alice", sender_type: "user" },
                  create_time: "2026-12-26T17:01:00.000Z",
                  content: "msg 1",
                },
                {
                  message_id: "om_backlog_2",
                  chat_id: "oc_1",
                  chat_type: "p2p",
                  sender: { id: "ou_a", name: "Alice", sender_type: "user" },
                  create_time: "2026-12-26T17:02:00.000Z",
                  content: "msg 2",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { messages: [] } }), stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const inbox = new InboxService(storage, lark, cfgStore);

    const round1 = await inbox.pollInbox({ advanceCursor: true });
    expect(round1.directMessages.map((m) => m.messageId)).toEqual(["om_backlog_1"]);
    // Cursor must not advance past backlog while om_backlog_2 is still pending
    expect(storage.getKv("poll_cursor_iso")).toBe(originalCursor);

    const round2 = await inbox.pollInbox({ advanceCursor: true });
    expect(round2.directMessages.map((m) => m.messageId)).toEqual(["om_backlog_2"]);
    expect(storage.getKv("poll_cursor_iso")).not.toBe(originalCursor);
  });

  it("resolves out-of-window reply_to attachments in getMessageContext and escalates quoted attachments to L2", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-inbox-reply-ref-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    cfgStore.update((cfg) => {
      cfg.modules.inbox.skipReadByMe = false;
      cfg.modules.inbox.skipRepliedByMe = false;
      cfg.runtime.cognitionMode = "auto";
      cfg.runtime.smartInboxRouting = true;
    });
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_app",
            identities: {
              user: { available: true, openId: "ou_me", userName: "Owner" },
              bot: { available: true },
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-search") && args.includes("p2p")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_ask_log",
                  chat_id: "oc_dev",
                  chat_type: "p2p",
                  sender: { id: "ou_dev", name: "Alice", sender_type: "user" },
                  msg_type: "text",
                  reply_to: "om_old_file",
                  create_time: "2026-12-27T10:00:00Z",
                  content: "帮我看下这个日志里的超时原因",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+chat-messages-list")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_ask_log",
                  msg_type: "text",
                  reply_to: "om_old_file",
                  sender: { id: "ou_dev", name: "Alice", sender_type: "user" },
                  create_time: "2026-12-27T10:00:00Z",
                  content: "帮我看下这个日志里的超时原因",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-mget")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_old_file",
                  msg_type: "file",
                  sender: { id: "ou_dev", name: "Alice", sender_type: "user" },
                  create_time: "2026-12-27T09:00:00Z",
                  content: '<file key="file_v3_log1" name="doip_trace.log"/>',
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { messages: [] } }), stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const inbox = new InboxService(storage, lark, cfgStore);

    // 1. Direct getMessageContext resolves out-of-window reply_to via mgetMessages
    const ctx = await inbox.getMessageContext({ chatId: "oc_dev", replyTo: "om_old_file", limit: 8 });
    expect(ctx.referencedMessages).toHaveLength(1);
    expect(ctx.referencedMessages[0]?.message_id).toBe("om_old_file");
    expect(String(ctx.referencedMessages[0]?.content ?? "")).toContain("doip_trace.log");

    // 2. Poll cycle deterministically escalates quoted attachment directly to L2 without calling L1 stateless router
    const generateStructured = vi.fn();
    let capturedPrompt = "";
    const createAndPrompt = vi.fn(async (params: { promptBuilder: (sid: string) => string }) => {
      capturedPrompt = params.promptBuilder("ses_l2_attach");
      return { sessionId: "ses_l2_attach" };
    });
    const res = await inbox.runPollCycle({
      hasStatelessGeneration: () => true,
      generateStructured,
      createAndPrompt,
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
    });

    expect(generateStructured).not.toHaveBeenCalled();
    expect(createAndPrompt).toHaveBeenCalledTimes(1);
    expect(res.sessionId).toBe("ses_l2_attach");
    expect(capturedPrompt).toContain('"reply_to": "om_old_file"');
    expect(capturedPrompt).toContain("feishu_download_message_resource");
  });
});
