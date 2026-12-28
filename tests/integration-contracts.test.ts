import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { acquireSharedRuntime } from "../src/core/coordinator.js";
import { validateFeishuCard20 } from "../src/core/card-validator.js";
import { LarkCliClient } from "../src/core/lark-client.js";
import { createOpenCodeCognitiveRuntime } from "../src/opencode/launcher.js";

/**
 * Derive real OpenCode V2 SessionMessageInfo & Event types straight from `@opencode/plugin`
 * so any future SDK contract drift is caught at compile time instead of slipping into production.
 */
type RealSessionMessageInfo = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number];
type RealSessionAssistantMessage = Extract<RealSessionMessageInfo, { type: "assistant" }>;
type RealSessionUserMessage = Extract<RealSessionMessageInfo, { type: "user" }>;

function makeRealUserMessage(id: string, text: string): RealSessionUserMessage {
  return {
    id,
    type: "user",
    time: { created: Date.now() },
    text,
  };
}

function makeRealAssistantMessage(
  id: string,
  text: string,
  finish: RealSessionAssistantMessage["finish"] = "stop",
): RealSessionAssistantMessage {
  return {
    id,
    type: "assistant",
    agent: "feishu-assistant",
    model: { providerID: "github-copilot", id: "gpt-5" },
    time: { created: Date.now(), completed: Date.now() },
    finish,
    content: [
      { type: "reasoning", text: "analyzing evidence..." },
      { type: "text", text },
    ],
  };
}

describe("Cross-Module Real-Contract Integration Pipelines", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    vi.restoreAllMocks();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("Pipeline A: Bot DM '巡检' -> real Scheduler -> real InboxService (L1 quick_reply + thread context) -> suppresses redundant text & Card 2.0 approval sends user reply", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-int-inbox-"));
    tempDirs.push(homeDir);

    const botTexts: string[] = [];
    const pushedCards: Array<Record<string, unknown>> = [];
    const userReplies: Array<{ messageId: string; text: string; replyInThread?: boolean }> = [];
    const observedL1Prompts: string[] = [];

    vi.spyOn(LarkCliClient.prototype, "getSelfIdentity").mockResolvedValue({
      openId: "ou_owner",
      userName: "Owner",
      appId: "cli_test",
      botAvailable: true,
    });
    vi.spyOn(LarkCliClient.prototype, "searchMessages").mockImplementation(async ({ chatType, isAtMe }) => {
      if (isAtMe) {
        return [
          {
            message_id: "om_grp_at_1",
            chat_id: "oc_dev_grp",
            chat_type: "group",
            chat_name: "核心研发群",
            thread_id: "omt_thread_1",
            sender: { id: "ou_alice", name: "Alice", sender_type: "user" },
            mentions: [{ id: "ou_owner" }],
            create_time: new Date(Date.now() - 60_000).toISOString(),
            content: "@Owner 下午三点能对齐一下方案吗？",
          },
        ];
      }
      if (chatType === "p2p") return [];
      return [];
    });
    vi.spyOn(LarkCliClient.prototype, "getMessagesReadStatus").mockResolvedValue({
      om_grp_at_1: false,
    });
    vi.spyOn(LarkCliClient.prototype, "listChatMessages").mockResolvedValue([
      {
        message_id: "om_grp_at_1",
        sender: { id: "ou_alice", name: "Alice", sender_type: "user" },
        create_time: new Date(Date.now() - 60_000).toISOString(),
        content: "@Owner 下午三点能对齐一下方案吗？",
      },
    ]);
    vi.spyOn(LarkCliClient.prototype, "listThreadMessages").mockResolvedValue([
      {
        message_id: "om_thread_ctx_0",
        sender: { id: "ou_alice", name: "Alice", sender_type: "user" },
        create_time: new Date(Date.now() - 120_000).toISOString(),
        content: "前面我们讨论了 DoIP 网关拆包方案",
      },
    ]);
    vi.spyOn(LarkCliClient.prototype, "isExternalChat").mockResolvedValue(false);
    vi.spyOn(LarkCliClient.prototype, "sendCardAsBot").mockImplementation(async ({ card }) => {
      expect(validateFeishuCard20(card)).toEqual([]);
      pushedCards.push(card);
      return { message_id: `om_card_${pushedCards.length}` };
    });
    vi.spyOn(LarkCliClient.prototype, "sendTextAsBot").mockImplementation(async ({ text }) => {
      botTexts.push(text);
      return { message_id: `om_txt_${botTexts.length}` };
    });
    vi.spyOn(LarkCliClient.prototype, "replyAsUser").mockImplementation(async (p) => {
      userReplies.push({ messageId: p.messageId, text: p.text, replyInThread: p.replyInThread });
      return { message_id: "om_user_reply_1" };
    });
    vi.spyOn(LarkCliClient.prototype, "updateInteractiveCard").mockResolvedValue({});

    const ctx = {
      location: { directory: "/mock/repo" },
      session: {
        create: vi.fn(async () => ({ id: "ses_unused" })),
        prompt: vi.fn(async () => ({})),
      },
      experimental: {
        generate: {
          text: vi.fn(async ({ prompt }: { prompt: string }) => {
            observedL1Prompts.push(prompt);
            return {
              text: JSON.stringify({
                decision: "quick_reply",
                reason: "简单排期确认",
                analysis: "Alice 在 DoIP 拆包方案话题里约下午三点对齐",
                replyText: "可以，下午三点直接拉会过一下拆包方案。",
                suggestedTasks: [],
              }),
            };
          }),
        },
      },
    } as unknown as Plugin.Context;

    const { runtime, release } = acquireSharedRuntime(homeDir);
    cleanups.push(release);
    const detach = runtime.attachLocationContext(
      ctx,
      createOpenCodeCognitiveRuntime(ctx, {
        monitor: runtime.sessionMonitor,
        getConfig: () => runtime.getConfig(),
      }),
    );
    cleanups.push(detach);

    // 1. Trigger REAL "巡检" through BotChatService -> real Scheduler -> real InboxService
    const botRes = await runtime.botChat.handleOwnerMessage({
      eventId: "ev_int_1",
      messageId: "om_bot_cmd_1",
      chatId: "oc_bot_dm",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "巡检",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });

    expect(botRes.ok).toBe(true);
    // Card 2.0 was pushed by L1 -> Bot DM MUST NOT send misleading "暂无需要建草稿" text!
    expect(pushedCards).toHaveLength(1);
    expect(botTexts).toHaveLength(0);
    // L1 prompt MUST include threadContext fetched from listThreadMessages
    expect(observedL1Prompts).toHaveLength(1);
    expect(observedL1Prompts[0]).toContain("threadContext");
    expect(observedL1Prompts[0]).toContain("DoIP 网关拆包方案");

    // 2. Approve the pushed draft through real CardActionRouter -> replyAsUser
    const pendingDraft = runtime.storage.listDrafts({ status: "pending" }).drafts[0]!;
    expect(pendingDraft.replyInThread).toBe(true);

    const cardRes = await runtime.cardRouter.handleRawEvent(
      {
        event_id: "evt_int_approve_1",
        operator_id: "ou_owner",
        token: "tok_int_1",
        message_id: pendingDraft.botNotifyMessageId ?? "om_card_1",
        action_name: `send__${pendingDraft.draftId}`,
        form_value: JSON.stringify({ reply_text: "三点半可以，我先看下拆包方案。" }),
      },
      "ou_owner",
    );

    expect(cardRes.ok).toBe(true);
    expect(validateFeishuCard20(cardRes.updatedCard!)).toEqual([]);
    expect(userReplies).toEqual([
      {
        messageId: "om_grp_at_1",
        text: "三点半可以，我先看下拆包方案。",
        replyInThread: true,
      },
    ]);
  });

  it("Pipeline B: Bot DM '晚报 YYYY-MM-DD' -> real Scheduler -> real DailyDigest isolates failing project while delivering healthy project & personal recap", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-int-digest-"));
    tempDirs.push(homeDir);
    new ConfigStore(homeDir).update((cfg) => {
      cfg.modules.archive.enabled = false;
      cfg.modules.dailyDigest.enabled = true;
    });

    const pushedCards: Array<Record<string, unknown>> = [];
    const personalPrompts: string[] = [];

    vi.spyOn(LarkCliClient.prototype, "getSelfIdentity").mockResolvedValue({
      openId: "ou_owner",
      userName: "Owner",
      appId: "cli_test",
      botAvailable: true,
    });
    vi.spyOn(LarkCliClient.prototype, "searchMessages").mockResolvedValue([
      {
        message_id: "om_me_sent_1",
        chat_id: "oc_alpha",
        chat_type: "group",
        chat_name: "ALPHA 核心群",
        sender: { id: "ou_owner", name: "Owner", sender_type: "user" },
        content: "已完成 DoIP 诊断超时问题定位并提交修复补丁",
        create_time: "2026-12-28T10:30:00+08:00",
      },
    ]);
    vi.spyOn(LarkCliClient.prototype, "listChatMessages").mockResolvedValue([]);
    vi.spyOn(LarkCliClient.prototype, "mgetMessages").mockResolvedValue([]);
    vi.spyOn(LarkCliClient.prototype, "searchMeetings").mockResolvedValue([
      { meeting_id: "mt_1", topic: "诊断架构评审会" },
    ]);
    vi.spyOn(LarkCliClient.prototype, "getMeeting").mockResolvedValue({
      meeting: {
        topic: "诊断架构评审会",
        participants: [
          {
            id: "ou_owner",
            first_join_time: String(Math.floor(Date.parse("2026-12-28T14:00:00+08:00") / 1000)),
            final_leave_time: String(Math.floor(Date.parse("2026-12-28T14:45:00+08:00") / 1000)),
          },
        ],
      },
    });
    vi.spyOn(LarkCliClient.prototype, "getMeetingDetail").mockResolvedValue({
      topic: "诊断架构评审会",
      summary: "确认 Q1 诊断协议切换到新网关框架",
    });
    vi.spyOn(LarkCliClient.prototype, "sendCardAsBot").mockImplementation(async ({ card }) => {
      expect(validateFeishuCard20(card)).toEqual([]);
      pushedCards.push(card);
      return { message_id: `om_digest_card_${pushedCards.length}` };
    });
    vi.spyOn(LarkCliClient.prototype, "sendTextAsBot").mockResolvedValue({ message_id: "om_txt_1" });

    const { runtime, release } = acquireSharedRuntime(homeDir);
    cleanups.push(release);

    // Seed two active projects: ALPHA (succeeds) and BETA (LLM throws error)
    const msgTime = "2026-12-28T09:00:00Z";
    runtime.storage.upsertArchiveMessages([
      {
        messageId: "om_a1",
        chatId: "oc_alpha",
        chatName: "ALPHA 群",
        project: "ALPHA",
        senderId: "ou_dev",
        senderName: "王工",
        senderType: "user",
        msgType: "text",
        createTime: msgTime,
        createTimeMs: Date.parse(msgTime),
        threadId: null,
        content: "ALPHA v2.4 已合入主线并通过冒烟",
        appLink: "",
      },
      {
        messageId: "om_b1",
        chatId: "oc_beta",
        chatName: "BETA 群",
        project: "BETA",
        senderId: "ou_dev",
        senderName: "赵工",
        senderType: "user",
        msgType: "text",
        createTime: msgTime,
        createTimeMs: Date.parse(msgTime),
        threadId: null,
        content: "BETA 编译环境仍在升级中",
        appLink: "",
      },
    ]);
    runtime.storage.updateChatSyncCursor({
      chatId: "oc_alpha",
      chatName: "ALPHA 群",
      project: "ALPHA",
      lastMessageTime: msgTime,
      lastMessageTimeMs: Date.parse(msgTime),
    });
    runtime.storage.updateChatSyncCursor({
      chatId: "oc_beta",
      chatName: "BETA 群",
      project: "BETA",
      lastMessageTime: msgTime,
      lastMessageTimeMs: Date.parse(msgTime),
    });

    const ctx = {
      location: { directory: "/mock/repo" },
      session: { create: vi.fn(), prompt: vi.fn() },
      experimental: {
        generate: {
          text: vi.fn(async ({ prompt }: { prompt: string }) => {
            if (prompt.includes("项目：BETA")) {
              throw new Error("simulated model timeout for BETA");
            }
            if (prompt.includes("项目：ALPHA")) {
              return {
                text: JSON.stringify({
                  patch: { currentBaseline: "v2.4 主线冒烟通过" },
                  items: [
                    { text: "v2.4 已合入主线并通过冒烟，可进入提测阶段", highlighted: true },
                  ],
                }),
              };
            }
            personalPrompts.push(prompt);
            return {
              text: JSON.stringify({
                items: [
                  { topic: "ALPHA 超时排查", detail: "定位 ALPHA DoIP 超时问题并提交修复补丁" },
                  { topic: "诊断架构评审会", detail: "参加评审会（14:00–14:45），确认 Q1 切换新网关框架" },
                ],
              }),
            };
          }),
        },
      },
    } as unknown as Plugin.Context;

    const detach = runtime.attachLocationContext(
      ctx,
      createOpenCodeCognitiveRuntime(ctx, {
        monitor: runtime.sessionMonitor,
        getConfig: () => runtime.getConfig(),
      }),
    );
    cleanups.push(detach);

    const res = await runtime.botChat.handleOwnerMessage({
      eventId: "ev_int_digest",
      messageId: "om_bot_digest_1",
      chatId: "oc_bot_dm",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "晚报 2026-12-28",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });

    expect(res.ok).toBe(true);
    // Both Track 1 (ALPHA + partial error highlight for BETA) and Track 2 (Personal Recap) pushed!
    expect(pushedCards).toHaveLength(2);
    expect(JSON.stringify(pushedCards[0])).toContain("ALPHA");
    expect(JSON.stringify(pushedCards[0])).toContain("部分项目蒸馏失败");
    expect(JSON.stringify(pushedCards[1])).toContain("定位 ALPHA DoIP 超时问题");
    // Personal prompt references exact JSON field names (detailSnippet & actualParticipationRange)
    expect(personalPrompts[0]).toContain("detailSnippet");
    expect(personalPrompts[0]).toContain("actualParticipationRange");
    // Local markdown files materialized cleanly
    expect(fs.existsSync(path.join(runtime.configStore.paths.projectsDir, "ALPHA.md"))).toBe(true);
    expect(fs.readFileSync(path.join(runtime.configStore.paths.dailyDir, "2026-12.md"), "utf8")).toContain(
      "## 2026-12-28",
    );
    // Job run recorded in SQLite via scheduler (not bypassed!)
    const digestRun = runtime.storage.listJobRuns().find((j) => j.jobId === "daily-digest");
    expect(digestRun?.status).toBe("ok");
  });

  it("Pipeline C: Bot DM L2 Deep Research & Quote-Reply Follow-Up using real @opencode/plugin SessionMessageInfo contract", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-int-deep-"));
    tempDirs.push(homeDir);

    const botReplies: Array<{ messageId: string; text: string }> = [];
    vi.spyOn(LarkCliClient.prototype, "getSelfIdentity").mockResolvedValue({
      openId: "ou_owner",
      userName: "Owner",
      appId: "cli_test",
      botAvailable: true,
    });
    vi.spyOn(LarkCliClient.prototype, "sendTextAsBot").mockImplementation(async ({ text }) => {
      const messageId = `om_bot_msg_${botReplies.length + 1}`;
      botReplies.push({ messageId, text });
      return { message_id: messageId };
    });

    const sessionTranscript: RealSessionMessageInfo[] = [];
    let promptCount = 0;

    const ctx = {
      location: { directory: "/mock/repo" },
      session: {
        create: vi.fn(async () => ({ id: "ses_real_v2_99" })),
        prompt: vi.fn(async ({ text }: { text: string }) => {
          promptCount += 1;
          sessionTranscript.push(makeRealUserMessage(`msg_u_${promptCount}`, text));
          if (promptCount === 1) {
            sessionTranscript.push(
              makeRealAssistantMessage("msg_a_1", "已定位到 src/gateway.cpp:88 缺少超时重置。"),
            );
          } else {
            sessionTranscript.push(
              makeRealAssistantMessage("msg_a_2", "确认仅影响重连路径，冷启动路径已重置。"),
            );
          }
          return {};
        }),
        wait: vi.fn(async () => {}),
        context: vi.fn(async () => [...sessionTranscript]),
      },
      experimental: {
        generate: {
          text: vi.fn(async () => ({
            text: JSON.stringify({
              action: "deep_research",
              researchGoal: "排查 src/gateway.cpp 超时重置问题",
            }),
          })),
        },
      },
    } as unknown as Plugin.Context;

    const { runtime, release } = acquireSharedRuntime(homeDir);
    cleanups.push(release);
    const detach = runtime.attachLocationContext(
      ctx,
      createOpenCodeCognitiveRuntime(ctx, {
        monitor: runtime.sessionMonitor,
        getConfig: () => runtime.getConfig(),
      }),
    );
    cleanups.push(detach);

    // Turn 1: Escalate to L2 -> real createOpenCodeCognitiveRuntime relays type='assistant' text!
    const turn1 = await runtime.botChat.handleOwnerMessage({
      eventId: "ev_d1",
      messageId: "om_u_deep_1",
      chatId: "oc_bot_dm",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "帮我查下本地代码里 gateway 超时为啥没重置",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(turn1.sessionId).toBe("ses_real_v2_99");
    await new Promise((r) => setTimeout(r, 30));

    const conclusion1 = botReplies.find((r) => r.text.includes("src/gateway.cpp:88"));
    expect(conclusion1).toBeDefined();

    // Turn 2: Quote-reply to Turn 1 conclusion -> real continueSession resumes & relays Turn 2 only!
    const turn2 = await runtime.botChat.handleOwnerMessage({
      eventId: "ev_d2",
      messageId: "om_u_deep_2",
      chatId: "oc_bot_dm",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "冷启动路径有这个问题吗？",
      replyTo: conclusion1!.messageId,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(turn2.sessionId).toBe("ses_real_v2_99");
    await new Promise((r) => setTimeout(r, 30));

    expect(botReplies.some((r) => r.text.includes("冷启动路径已重置"))).toBe(true);
    expect(ctx.session.create).toHaveBeenCalledTimes(1);
    expect(ctx.session.prompt).toHaveBeenCalledTimes(2);
  });
});
