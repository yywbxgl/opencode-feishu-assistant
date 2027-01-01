import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { CardActionRouter } from "../src/core/card-router.js";
import type { CognitiveRuntime } from "../src/core/cognition.js";
import { LarkCliClient, type LarkCommandRunner } from "../src/core/lark-client.js";
import { AssistantStorage } from "../src/core/storage.js";
import { hasSelfReplyAfter, isAtAllOnly } from "../src/modules/inbox/filters.js";
import {
  formatGroupSenderMention,
  InboxService,
} from "../src/modules/inbox/service.js";

function makeL2OnlyRuntime(
  createAndPrompt: CognitiveRuntime["createAndPrompt"],
): CognitiveRuntime {
  return {
    hasStatelessGeneration: () => false,
    generateText: vi.fn(async () => {
      throw new Error("stateless disabled");
    }),
    generateStructured: vi.fn(async () => {
      throw new Error("stateless disabled");
    }),
    sendPhonePush: vi.fn(async () => {}),
    clearPhonePush: vi.fn(async () => {}),
    createAndPrompt,
  };
}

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

    const createAndPrompt = vi.fn<CognitiveRuntime["createAndPrompt"]>(async (p) => {
      const prompt = p.promptBuilder("ses_triage_1");
      expect(prompt).toContain("om_direct");
      expect(prompt).toContain("Gerrit PR #1234");
      expect(prompt).toContain("ses_triage_1");
      return { sessionId: "ses_triage_1" };
    });

    const cycle = await inbox.runPollCycle(makeL2OnlyRuntime(createAndPrompt));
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

    const round1 = await inbox.pollInbox({ advanceCursor: true, maxMessages: 1 });
    expect(round1.directMessages.map((m) => m.messageId)).toEqual(["om_backlog_1"]);
    // Cursor must not advance past backlog while om_backlog_2 is still pending
    expect(storage.getKv("poll_cursor_iso")).toBe(originalCursor);

    const round2 = await inbox.pollInbox({ advanceCursor: true, maxMessages: 1 });
    expect(round2.directMessages.map((m) => m.messageId)).toEqual(["om_backlog_2"]);
    expect(storage.getKv("poll_cursor_iso")).not.toBe(originalCursor);
  });

  it("resolves out-of-window reply_to attachments in getMessageContext and escalates quoted attachments to L2", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-inbox-reply-ref-"));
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
      generateText: vi.fn(async () => ({ text: "{}" })),
      generateStructured,
      createAndPrompt,
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
    });

    expect(generateStructured).not.toHaveBeenCalled();
    expect(createAndPrompt).toHaveBeenCalledTimes(1);
    expect(res.sessionId).toBe("ses_l2_attach");
    expect(capturedPrompt).toContain('"reply_to": "om_old_file"');
    expect(capturedPrompt).toContain("feishu.download_message_resource");
  });

  it("debounces very fresh P2P bursts and batches consecutive messages from the same chat into one Card 2.0", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-inbox-batch-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const tBase = Date.parse("2026-12-28T10:00:00.000Z");
    let currentMessages = [
      {
        message_id: "om_b1",
        chat_id: "oc_bob",
        chat_type: "p2p",
        sender: { id: "ou_bob", name: "Bob", sender_type: "user" },
        create_time: new Date(tBase).toISOString(),
        content: "在吗",
      },
    ];

    const sentCards: Array<Record<string, unknown>> = [];
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args, opts) => {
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
          stdout: JSON.stringify({ ok: true, data: { messages: currentMessages } }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-send")) {
        if (opts?.stdinText) sentCards.push(JSON.parse(opts.stdinText));
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, data: { message_id: `om_card_${sentCards.length}` } }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { messages: [], external: false } }), stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const inbox = new InboxService(storage, lark, cfgStore);

    const generateStructured: CognitiveRuntime["generateStructured"] = vi.fn(async ({ schema }) =>
      schema.parse({
        decision: "quick_reply",
        reason: "合并回复 Bob 的连发消息",
        analysis: "Bob 询问明天下午是否方便对齐接口",
        replyText: "在的，明天下午三点方便，到时候直接聊。",
      }),
    );
    const runtime: CognitiveRuntime = {
      hasStatelessGeneration: () => true,
      generateText: vi.fn(async () => ({ text: "{}" })),
      generateStructured,
      createAndPrompt: vi.fn(async () => ({ sessionId: "unused" })),
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
    };

    // Poll 1: 5s after "在吗" (< 20s debounce) -> deferred without calling L1 or marking processed
    const r1 = await inbox.runPollCycle(runtime, { nowMs: tBase + 5_000 });
    expect(r1.deferredCount).toBe(1);
    expect(r1.quickDrafted).toBe(0);
    expect(generateStructured).not.toHaveBeenCalled();
    expect(storage.isMessageProcessed("om_b1")).toBe(false);

    // Bob finishes his burst with 2 more messages
    currentMessages = [
      ...currentMessages,
      {
        message_id: "om_b2",
        chat_id: "oc_bob",
        chat_type: "p2p",
        sender: { id: "ou_bob", name: "Bob", sender_type: "user" },
        create_time: new Date(tBase + 8_000).toISOString(),
        content: "问个事",
      },
      {
        message_id: "om_b3",
        chat_id: "oc_bob",
        chat_type: "p2p",
        sender: { id: "ou_bob", name: "Bob", sender_type: "user" },
        create_time: new Date(tBase + 12_000).toISOString(),
        content: "明天下午三点对齐下接口方便吗？",
      },
    ];

    // Poll 2: 35s after tBase (newest message is 23s old >= 20s) -> batched into ONE L1 call & ONE Card 2.0!
    const r2 = await inbox.runPollCycle(runtime, { nowMs: tBase + 35_000 });
    expect(r2.deferredCount).toBe(0);
    expect(r2.quickDrafted).toBe(1);
    expect(generateStructured).toHaveBeenCalledTimes(1);
    expect(sentCards).toHaveLength(1);

    const pending = storage.listDrafts({ status: "pending" }).drafts;
    expect(pending).toHaveLength(1);
    expect(pending[0]?.messageId).toBe("om_b3");
    expect(pending[0]?.originalContent).toBe("在吗\n问个事\n明天下午三点对齐下接口方便吗？");
  });

  it("reconciles manually-replied pending drafts in-place and intercepts duplicate sends at card confirmation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-inbox-manual-replied-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const calls: string[][] = [];
    let chatMessages: Record<string, unknown>[] = [];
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
      if (args.includes("+chat-messages-list")) {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, data: { messages: chatMessages } }),
          stderr: "",
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, data: { message_id: "om_bot_card_1", external: false } }),
        stderr: "",
        timedOut: false,
      };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const inbox = new InboxService(storage, lark, cfgStore);
    const router = new CardActionRouter(storage, lark, { selfOpenId: "ou_me" });
    inbox.registerCardHandlers(router);

    // Case A: Background reconciliation greys out a pending draft once user replies manually in original chat
    storage.markMessageProcessed({
      messageId: "om_orig_a",
      chatId: "oc_chat_a",
      chatType: "p2p",
      senderId: "ou_alice",
      senderName: "Alice",
      createTime: "2026-12-28T09:00:00Z",
      status: "dispatched",
    });
    const { draft: draftA } = await inbox.createAndPushDraft({
      messageId: "om_orig_a",
      chatId: "oc_chat_a",
      chatType: "p2p",
      chatName: "Alice",
      senderId: "ou_alice",
      senderName: "Alice",
      originalContent: "周会纪要发一下？",
      analysis: "索要周会纪要",
      replyText: "我这就发你。",
      notifySelfViaBot: true,
    });

    chatMessages = [
      {
        message_id: "om_manual_reply_a",
        sender: { id: "ou_me", name: "Owner", sender_type: "user" },
        create_time: "2026-12-28T09:02:00Z",
        content: "刚发你邮箱了",
      },
      {
        message_id: "om_orig_a",
        sender: { id: "ou_alice", name: "Alice", sender_type: "user" },
        create_time: "2026-12-28T09:00:00Z",
        content: "周会纪要发一下？",
      },
    ];

    const rec = await inbox.reconcileManuallyRepliedPendingDrafts();
    expect(rec.reconciled).toBe(1);
    expect(storage.getDraft(draftA.draftId)?.status).toBe("rejected");
    expect(storage.getDraft(draftA.draftId)?.rejectReason).toBe("manual_replied");
    expect(
      calls.some((a) => a.includes("PATCH") && a.some((x) => x.includes("/open-apis/im/v1/messages/om_bot_card_1"))),
    ).toBe(true);

    // Case B: Card send click is intercepted if owner manually replied after draft creation
    storage.markMessageProcessed({
      messageId: "om_orig_b",
      chatId: "oc_chat_b",
      chatType: "p2p",
      senderId: "ou_bob",
      senderName: "Bob",
      createTime: "2026-12-28T09:10:00Z",
      status: "dispatched",
    });
    const { draft: draftB } = await inbox.createAndPushDraft({
      messageId: "om_orig_b",
      chatId: "oc_chat_b",
      chatType: "p2p",
      chatName: "Bob",
      senderId: "ou_bob",
      senderName: "Bob",
      originalContent: "构建好了吗？",
      analysis: "询问构建状态",
      replyText: "好了，刚过。",
      notifySelfViaBot: true,
    });

    chatMessages = [
      {
        message_id: "om_manual_reply_b",
        sender: { id: "ou_me", name: "Owner", sender_type: "user" },
        create_time: "2026-12-28T09:11:00Z",
        content: "刚跑完了，绿了",
      },
    ];

    const clickRes = await router.handleRawEvent({
      event_id: "evt_send_dup_guard",
      operator_id: "ou_me",
      token: "tok_b",
      action_name: `send__${draftB.draftId}`,
      action_value: JSON.stringify({ action: "draft:send", draft_id: draftB.draftId }),
      form_value: JSON.stringify({ reply_text: "好了，刚过。" }),
    });

    expect(clickRes.ok).toBe(true);
    expect(clickRes.action).toBe("draft:manual_replied");
    expect(storage.getDraft(draftB.draftId)?.status).toBe("rejected");
    expect(storage.getDraft(draftB.draftId)?.rejectReason).toBe("manual_replied");
    // Must NEVER invoke replyAsUser when manual reply already exists!
    expect(calls.some((a) => a.includes("+messages-reply"))).toBe(false);
    expect(JSON.stringify(clickRes.updatedCard)).toContain("已手动回复");
  });

  it("blocks external-chat send server-side, retries on L2 launch failure without losing messages, and avoids false group self-reply suppression", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-inbox-safety-"));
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
      if (args.includes("+messages-search") && args.includes("p2p")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_retry_1",
                  chat_id: "oc_bob",
                  chat_type: "p2p",
                  sender: { id: "ou_bob", name: "Bob", sender_type: "user" },
                  create_time: "2026-12-28T08:00:00Z",
                  content: "帮查下这个崩溃日志",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, data: { messages: [], message_id: "om_ext_card" } }),
        stderr: "",
        timedOut: false,
      };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const inbox = new InboxService(storage, lark, cfgStore);
    const router = new CardActionRouter(storage, lark, { selfOpenId: "ou_me" });
    inbox.registerCardHandlers(router);

    // 1. Server-side external chat send guard: even if callback fires, replyAsUser must NEVER run
    const { draft: extDraft } = await inbox.createAndPushDraft({
      messageId: "om_ext_msg",
      chatId: "oc_ext_chat",
      chatType: "p2p",
      chatName: "Vendor",
      senderId: "ou_vendor",
      senderName: "Vendor",
      originalContent: "合同发你了",
      analysis: "外部供应商消息",
      replyText: "收到",
      isExternal: true,
      notifySelfViaBot: true,
    });
    const extClick = await router.handleRawEvent({
      event_id: "evt_ext_send",
      operator_id: "ou_me",
      token: "tok_ext",
      action_name: `send__${extDraft.draftId}`,
      action_value: JSON.stringify({ action: "draft:send", draft_id: extDraft.draftId }),
      form_value: JSON.stringify({ reply_text: "收到" }),
    });
    expect(extClick.ok).toBe(false);
    expect(calls.some((a) => a.includes("+messages-reply"))).toBe(false);
    expect(storage.getDraft(extDraft.draftId)?.status).toBe("pending");

    // 2. Two-phase cursor: if L2 createAndPrompt fails, message stays unprocessed for next poll retry
    const failingRuntime = makeL2OnlyRuntime(
      vi.fn(async () => {
        throw new Error("OpenCode server temporarily busy");
      }),
    );
    await expect(inbox.runPollCycle(failingRuntime, { manual: true })).rejects.toThrow(
      /temporarily busy/,
    );
    expect(storage.isMessageProcessed("om_retry_1")).toBe(false);

    const succeedingRuntime = makeL2OnlyRuntime(
      vi.fn(async () => ({ sessionId: "ses_recovered_1" })),
    );
    const recovered = await inbox.runPollCycle(succeedingRuntime, { manual: true });
    expect(recovered.sessionId).toBe("ses_recovered_1");
    expect(storage.isMessageProcessed("om_retry_1")).toBe(true);

    // 3. Group chat hasSelfReplyAfter: replying to Bob on unrelated topic does NOT suppress Alice's @me
    const t0 = Date.parse("2026-12-28T10:00:00Z");
    const groupMsgs: Record<string, unknown>[] = [
      {
        message_id: "om_unrelated_self",
        sender: { id: "ou_me", name: "Owner" },
        create_time: "2026-12-28T10:02:00Z",
        content: "@Bob 好的，晚点合入",
        mentions: [{ id: "ou_bob" }],
      },
    ];
    expect(
      hasSelfReplyAfter(groupMsgs, "ou_me", "om_alice_at", t0, {
        chatType: "group",
        targetThreadId: null,
        targetSenderId: "ou_alice",
        targetSenderName: "Alice",
      }),
    ).toBe(false);

    // Quoting Alice's message directly DOES count as a reply
    groupMsgs.push({
      message_id: "om_reply_alice",
      sender: { id: "ou_me", name: "Owner" },
      reply_to: "om_alice_at",
      create_time: "2026-12-28T10:03:00Z",
      content: "我来看下",
    });
    expect(
      hasSelfReplyAfter(groupMsgs, "ou_me", "om_alice_at", t0, {
        chatType: "group",
        targetThreadId: null,
        targetSenderId: "ou_alice",
        targetSenderName: "Alice",
      }),
    ).toBe(true);
  });

  it("supports opt-in Feishu flag trigger (default off, baseline watermark, bypasses read/reply/processed, auto-cancels flag, safe retry & reconciliation)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-inbox-flag-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    // 0. Default config has flagTrigger disabled
    expect(cfgStore.load().modules.inbox.flagTrigger).toBe(false);

    const calls: string[][] = [];
    let flagMode: "baseline" | "new_flags" = "baseline";
    let recentChatMessages: Record<string, unknown>[] = [];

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
      if (args.includes("+flag-list")) {
        if (flagMode === "baseline") {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                flag_items: [
                  {
                    item_id: "om_old_preexisting",
                    item_type: "default",
                    flag_type: "message",
                    create_time: "1735000000000",
                    update_time: "1735000000000",
                  },
                ],
                delete_flag_items: [],
                has_more: false,
                page_token: "tok_base_1",
              },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              flag_items: [
                // Non-message chat flag -> ignored
                {
                  item_id: "oc_chat_flag",
                  item_type: "1",
                  flag_type: "1",
                  create_time: "1735200000000",
                  update_time: "1735200000000",
                },
                // Flagged & canceled in same batch -> ignored
                {
                  item_id: "om_canceled_same_batch",
                  item_type: "default",
                  flag_type: "message",
                  create_time: "1735200001000",
                  update_time: "1735200001000",
                },
                // Real read & already-skipped message -> MUST trigger!
                {
                  item_id: "om_read_then_flagged",
                  item_type: "default",
                  flag_type: "message",
                  create_time: "1735200002000",
                  update_time: "1735200002000",
                },
                // Assistant bot DM card accidentally flagged -> MUST NOT loop
                {
                  item_id: "om_bot_dm_card",
                  item_type: "default",
                  flag_type: "message",
                  create_time: "1735200003000",
                  update_time: "1735200003000",
                },
              ],
              delete_flag_items: [
                {
                  item_id: "om_canceled_same_batch",
                  item_type: "default",
                  flag_type: "message",
                  create_time: "1735200001000",
                  update_time: "1735200005000",
                },
              ],
              has_more: false,
              page_token: "tok_next_2",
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
                  message_id: "om_read_then_flagged",
                  chat_id: "oc_proj_grp",
                  msg_type: "text",
                  create_time: "2026-12-28T08:00:00Z",
                  sender: { id: "ou_colleague", name: "Alice", sender_type: "user" },
                  content: "这个接口超时帮忙排查下原因",
                  message_app_link: "https://applink.feishu.cn/client/chat/open?openChatId=oc_proj_grp",
                },
                {
                  message_id: "om_bot_dm_card",
                  chat_id: "oc_bot_dm",
                  msg_type: "interactive",
                  create_time: "2026-12-28T08:10:00Z",
                  sender: { id: "cli_app", name: "AssistantBot", sender_type: "app" },
                  content: "[Card]",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("chats") && args.includes("get")) {
        const chatIdx = args.indexOf("--chat-id");
        const cid = chatIdx >= 0 ? args[chatIdx + 1] : "";
        if (cid === "oc_bot_dm") {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, data: { chat_mode: "p2p", name: "", external: false } }),
            stderr: "",
            timedOut: false,
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { chat_mode: "group", name: "Core Dev Group", external: false },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+chat-messages-list")) {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, data: { messages: recentChatMessages } }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+flag-cancel")) {
        return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, data: { messages: [], message_id: "om_bot_card_flag" } }),
        stderr: "",
        timedOut: false,
      };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const inbox = new InboxService(storage, lark, cfgStore);

    // 1. With flagTrigger=false, +flag-list must NEVER be called
    const idleRes = await inbox.runPollCycle(
      makeL2OnlyRuntime(vi.fn(async () => ({ sessionId: "unused" }))),
    );
    expect(idleRes.sessionId).toBeNull();
    expect(calls.some((a) => a.includes("+flag-list"))).toBe(false);

    // 2. Enable flagTrigger -> first poll only captures baseline watermark without triggering pre-existing flags
    cfgStore.update((cfg) => {
      cfg.modules.inbox.flagTrigger = true;
    });
    const baseLaunch = vi.fn<CognitiveRuntime["createAndPrompt"]>(async () => ({ sessionId: "should_not_run" }));
    const baseRes = await inbox.runPollCycle(makeL2OnlyRuntime(baseLaunch));
    expect(baseRes.sessionId).toBeNull();
    expect(baseLaunch).not.toHaveBeenCalled();
    expect(storage.getKv("flag_poll_page_token")).toBe("tok_base_1");
    expect(calls.some((a) => a.includes("+flag-cancel"))).toBe(false);

    // 3. Mark om_read_then_flagged as previously skipped_read (already read & skipped earlier)
    storage.markMessageProcessed({
      messageId: "om_read_then_flagged",
      chatId: "oc_proj_grp",
      chatType: "group",
      senderId: "ou_colleague",
      senderName: "Alice",
      createTime: "2026-12-28T08:00:00Z",
      status: "skipped_read",
    });
    flagMode = "new_flags";

    // 3a. Failure atomicity: if L2 dispatch fails, do NOT cancel flag and do NOT advance flag token
    const failLaunch = vi.fn<CognitiveRuntime["createAndPrompt"]>(async () => {
      throw new Error("temporary failure");
    });
    await expect(inbox.runPollCycle(makeL2OnlyRuntime(failLaunch))).rejects.toThrow(/temporary failure/);
    expect(storage.getKv("flag_poll_page_token")).toBe("tok_base_1");
    expect(calls.some((a) => a.includes("+flag-cancel"))).toBe(false);

    // 3b. Next poll succeeds: dispatches L2 with [飞书标记] title, auto-cancels flag, and advances token
    let capturedPrompt = "";
    let capturedTitle = "";
    const okLaunch = vi.fn<CognitiveRuntime["createAndPrompt"]>(async (p) => {
      capturedTitle = p.title;
      capturedPrompt = p.promptBuilder("ses_flagged_1");
      return { sessionId: "ses_flagged_1" };
    });
    const okRes = await inbox.runPollCycle(makeL2OnlyRuntime(okLaunch));
    expect(okRes.sessionId).toBe("ses_flagged_1");
    expect(capturedTitle).toContain("[飞书标记]");
    expect(capturedPrompt).toContain('"trigger_reason": "flagged"');
    expect(capturedPrompt).toContain("Core Dev Group");
    expect(storage.getKv("flag_poll_page_token")).toBe("tok_next_2");
    expect(
      calls.some((a) => a.includes("+flag-cancel") && a.includes("om_read_then_flagged")),
    ).toBe(true);
    expect(
      calls.some((a) => a.includes("+flag-cancel") && a.includes("om_bot_dm_card")),
    ).toBe(false);

    // 4. Reconciliation guard: an earlier self-reply BEFORE flagging must NOT grey out the newly created draft,
    //    whereas a manual self-reply AFTER flagging DOES reconcile it.
    const { draft } = await inbox.createAndPushDraft({
      messageId: "om_read_then_flagged",
      chatId: "oc_proj_grp",
      chatType: "group",
      chatName: "Core Dev Group",
      senderId: "ou_colleague",
      senderName: "Alice",
      originalContent: "这个接口超时帮忙排查下原因",
      analysis: "已排查代码",
      replyText: "定位到了，是连接池超时配置偏小。",
      notifySelfViaBot: true,
    });

    // Self reply from 08:05 (before flagging happened) -> must NOT reconcile
    recentChatMessages = [
      {
        message_id: "om_early_self_reply",
        sender: { id: "ou_me", name: "Owner", sender_type: "user" },
        reply_to: "om_read_then_flagged",
        create_time: "2026-12-28T08:05:00Z",
        content: "我待会看下",
      },
    ];
    const recBefore = await inbox.reconcileManuallyRepliedPendingDrafts();
    expect(recBefore.reconciled).toBe(0);
    expect(storage.getDraft(draft.draftId)?.status).toBe("pending");

    // Self reply sent AFTER flagging (future timestamp) -> MUST reconcile
    recentChatMessages = [
      {
        message_id: "om_post_flag_self_reply",
        sender: { id: "ou_me", name: "Owner", sender_type: "user" },
        reply_to: "om_read_then_flagged",
        create_time: new Date(Date.now() + 60_000).toISOString(),
        content: "刚自己手动回了",
      },
    ];
    const recAfter = await inbox.reconcileManuallyRepliedPendingDrafts();
    expect(recAfter.reconciled).toBe(1);
    expect(storage.getDraft(draft.draftId)?.status).toBe("rejected");
    expect(storage.getDraft(draft.draftId)?.rejectReason).toBe("manual_replied");
  });

  it("converts @<senderName> into native Feishu <at> tag for group replies while keeping readable text in draft & card", async () => {
    expect(
      formatGroupSenderMention("@Alice 已处理", {
        chatType: "group",
        senderId: "ou_alice_1",
        senderName: "Alice",
      }),
    ).toBe('<at user_id="ou_alice_1">Alice</at> 已处理');

    expect(
      formatGroupSenderMention("收到，@张三 已处理", {
        chatType: "group",
        senderId: "ou_zs_1",
        senderName: "张三",
      }),
    ).toBe('收到，<at user_id="ou_zs_1">张三</at> 已处理');

    // Guardrails: p2p chats, emails, longer ASCII names, and other names remain untouched
    expect(
      formatGroupSenderMention("@Alice 已处理", {
        chatType: "p2p",
        senderId: "ou_alice_1",
        senderName: "Alice",
      }),
    ).toBe("@Alice 已处理");
    expect(
      formatGroupSenderMention("联系 dev@Alice.com 或 @AliceSmith 和 @Bob", {
        chatType: "group",
        senderId: "ou_alice_1",
        senderName: "Alice",
      }),
    ).toBe("联系 dev@Alice.com 或 @AliceSmith 和 @Bob");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-inbox-mention-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    let sentReplyStdin = "";
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args, opts) => {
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
        sentReplyStdin = opts.stdinText ?? "";
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, data: { message_id: "om_group_reply_1" } }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+chat-messages-list")) {
        return { code: 0, stdout: JSON.stringify({ ok: true, data: { messages: [] } }), stderr: "", timedOut: false };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, data: { message_id: "om_card_mention", external: false } }),
        stderr: "",
        timedOut: false,
      };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const inbox = new InboxService(storage, lark, cfgStore);
    const router = new CardActionRouter(storage, lark, { selfOpenId: "ou_me" });
    inbox.registerCardHandlers(router);

    const { draft } = await inbox.createAndPushDraft({
      messageId: "om_grp_orig_1",
      chatId: "oc_grp_1",
      chatType: "group",
      chatName: "Core Dev Group",
      senderId: "ou_alice_1",
      senderName: "Alice",
      originalContent: "请帮忙流转下状态",
      analysis: "需要回复状态已流转",
      replyText: "已处理",
      analysisSessionId: "ses_mention_1",
    });

    const res = await router.handleRawEvent({
      event_id: "evt_group_mention_send",
      operator_id: "ou_me",
      token: "tok_grp_1",
      action_name: `send__${draft.draftId}`,
      action_value: JSON.stringify({ action: "draft:send", draft_id: draft.draftId }),
      form_value: JSON.stringify({ reply_text: "@Alice 已处理" }),
    });

    expect(res.ok).toBe(true);
    expect(sentReplyStdin).toBe('<at user_id="ou_alice_1">Alice</at> 已处理');
    const sentDraft = storage.getDraft(draft.draftId);
    expect(sentDraft?.replyText).toBe("@Alice 已处理");
    const updatedCardJson = JSON.stringify(res.updatedCard);
    expect(updatedCardJson).toContain("@Alice 已处理");
    expect(updatedCardJson).not.toContain("<at user_id=");
  });

  it("injects read-only KNOWLEDGE.md (with mtime and conflict-escalation rule) into L1 routing and L2 triage prompts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-inbox-knowledge-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    cfgStore.update((cfg) => {
      cfg.modules.inbox.debounceSeconds = 0;
    });
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const knowledgeRaw = "## ALPHA\n- 固定口径：对外统一按 v2.0 协议交付\n";
    fs.writeFileSync(cfgStore.paths.knowledgePath, knowledgeRaw, "utf8");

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
                  message_id: "om_k_1",
                  chat_id: "oc_k_1",
                  chat_type: "p2p",
                  chat_name: "Alice",
                  sender: { id: "ou_alice", name: "Alice" },
                  msg_type: "text",
                  create_time: new Date(Date.now() - 120_000).toISOString(),
                  content: "ALPHA 现在对外协议是按 v1 还是 v2？",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, data: { messages: [] } }),
        stderr: "",
        timedOut: false,
      };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const inbox = new InboxService(storage, lark, cfgStore);

    let capturedL1Prompt = "";
    let capturedL2Prompt = "";
    const cognition = {
      hasStatelessGeneration: () => true,
      generateText: vi.fn(async () => ({ text: "" })),
      generateStructured: vi.fn(async ({ prompt }: { prompt: string }) => {
        capturedL1Prompt = prompt;
        return {
          decision: "deep_research" as const,
          reason: "需核实协议版本最新群聊动态",
          analysis: "",
          replyText: "",
          suggestedTasks: [],
        } as never;
      }),
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
      createAndPrompt: vi.fn(async (p: { title: string; promptBuilder: (id: string) => string }) => {
        capturedL2Prompt = p.promptBuilder("ses_k_1");
        return { sessionId: "ses_k_1" };
      }),
    };

    const res = await inbox.runPollCycle(cognition);
    expect(res.sessionId).toBe("ses_k_1");
    expect(capturedL1Prompt).toContain("KNOWLEDGE.md");
    expect(capturedL1Prompt).toContain("对外统一按 v2.0 协议交付");
    expect(capturedL1Prompt).toContain("deep_research");
    expect(capturedL2Prompt).toContain("KNOWLEDGE.md");
    expect(capturedL2Prompt).toContain("manualKnowledge.updatedAt");
    expect(fs.readFileSync(cfgStore.paths.knowledgePath, "utf8")).toBe(knowledgeRaw);
  });
});
