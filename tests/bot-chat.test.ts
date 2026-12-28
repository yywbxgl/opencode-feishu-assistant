import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { BotMessageRouter } from "../src/core/bot-router.js";
import type { CognitiveRuntime } from "../src/core/cognition.js";
import type { LarkCliClient } from "../src/core/lark-client.js";
import { AssistantStorage } from "../src/core/storage.js";
import { ArchiveService } from "../src/modules/archive/service.js";
import { BotChatService, formatManualJobReply } from "../src/modules/bot-chat/service.js";
import { DailyDigestService } from "../src/modules/daily-digest/service.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { StyleReviewService } from "../src/modules/style-review/service.js";

const tmpDirs: string[] = [];
function makeTmpHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-botchat-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Bidirectional Owner-Only BotChat (BotMessageRouter + BotChatService)", () => {
  it("enforces p2p-only, owner-only, and message_id deduplication guardrails", async () => {
    const home = makeTmpHome();
    const configStore = new ConfigStore(home);
    const storage = new AssistantStorage(configStore.paths.dbPath);
    const mockLark = {} as LarkCliClient;
    const router = new BotMessageRouter(storage, mockLark, { selfOpenId: "ou_owner" });

    const handled: string[] = [];
    router.setHandler((ev) => {
      handled.push(ev.content);
      return { ok: true };
    });

    // 1. Group chat -> ignored
    const r1 = await router.handleRawEvent({
      chat_type: "group",
      sender_type: "user",
      sender_id: "ou_owner",
      message_id: "om_1",
      content: "hello",
    });
    expect(r1.ignored).toBe(true);
    expect(r1.reason).toBe("non_p2p_chat");

    // 2. Stranger -> blocked
    const r2 = await router.handleRawEvent({
      chat_type: "p2p",
      sender_type: "user",
      sender_id: "ou_stranger",
      message_id: "om_2",
      content: "steal secrets",
    });
    expect(r2.ok).toBe(false);
    expect(r2.reason).toBe("unauthorized_sender");

    // 2b. Fail-closed when ownerId is unset or sender_id is missing
    const uninitRouter = new BotMessageRouter(storage, mockLark);
    const rUninit = await uninitRouter.handleRawEvent({
      chat_type: "p2p",
      sender_type: "user",
      sender_id: "ou_owner",
      message_id: "om_uninit",
      content: "状态",
    });
    expect(rUninit.ok).toBe(false);
    expect(rUninit.reason).toBe("unauthorized_sender");

    // 3. Owner P2P -> accepted once, duplicate ignored
    const r3 = await router.handleRawEvent({
      chat_type: "p2p",
      sender_type: "user",
      sender_id: "ou_owner",
      message_id: "om_3",
      content: "状态",
    });
    const r4 = await router.handleRawEvent({
      chat_type: "p2p",
      sender_type: "user",
      sender_id: "ou_owner",
      message_id: "om_3",
      content: "状态",
    });
    expect(r3.ok).toBe(true);
    expect(r4.ignored).toBe(true);
    expect(r4.reason).toBe("duplicate_message");
    expect(handled).toEqual(["状态"]);

    storage.close();
  });

  it("handles fast commands, draft rewrite replies, L1 memory Q&A, and L2 deep research escalation", async () => {
    const home = makeTmpHome();
    const configStore = new ConfigStore(home);
    const storage = new AssistantStorage(configStore.paths.dbPath);

    const botTexts: string[] = [];
    const botCards: Array<Record<string, unknown>> = [];
    const mockLark = {
      getSelfIdentity: vi.fn(async () => ({ openId: "ou_owner", name: "Me", botAvailable: true })),
      isExternalChat: vi.fn(async () => false),
      sendTextAsBot: vi.fn(async ({ text }: { text: string }) => {
        botTexts.push(text);
        return { message_id: `om_bot_txt_${botTexts.length}` };
      }),
      sendCardAsBot: vi.fn(async ({ card }: { card: Record<string, unknown> }) => {
        botCards.push(card);
        return { message_id: `om_bot_card_${botCards.length}` };
      }),
    } as unknown as LarkCliClient;

    // Seed archived group memory and a pending draft
    storage.upsertArchiveMessages([
      {
        messageId: "om_arch_1",
        chatId: "oc_alpha",
        chatName: "ALPHA 核心群",
        project: "ALPHA",
        senderId: "ou_dev",
        senderName: "王工",
        senderType: "user",
        msgType: "text",
        content: "DoIP 超时根因已定位，是网关缓冲区未及时释放",
        threadId: "",
        createTime: new Date().toISOString(),
        createTimeMs: Date.now(),
        appLink: "",
        isNoise: false,
      },
    ]);

    const archive = new ArchiveService(storage, mockLark, configStore);
    const inbox = new InboxService(storage, mockLark, configStore);
    const dailyDigest = new DailyDigestService(storage, mockLark, configStore, archive);
    const styleReview = new StyleReviewService(storage, mockLark, configStore);

    const createdDraft = await inbox.createAndPushDraft({
      messageId: "om_orig_1",
      chatId: "oc_alice",
      chatType: "p2p",
      chatName: "Alice",
      senderId: "ou_alice",
      senderName: "Alice",
      originalContent: "这个需求明天能给吗？",
      analysis: "需求排期询问",
      replyText: "明天给不了，太赶了。",
      notifySelfViaBot: true,
    });

    const mockCognition: CognitiveRuntime = {
      hasStatelessGeneration: () => true,
      generateText: vi.fn(async () => ({ text: "{}" })),
      generateStructured: vi.fn(async ({ prompt, schema }) => {
        if (prompt.includes("改写一条待审批的飞书回复草稿")) {
          return schema.parse({
            replyText: "我先评估下工作量，明天中午前给你明确排期。",
            analysis: "已按要求调整为更委婉稳妥的措辞",
          });
        }
        const userLine = prompt.match(/用户消息：([^\n]+)/)?.[1] ?? "";
        if (userLine.includes("DoIP")) {
          return schema.parse({
            action: "answer",
            reply: "根据 ALPHA 核心群记录，王工已定位 DoIP 超时根因是网关缓冲区未及时释放。",
          });
        }
        return schema.parse({
          action: "deep_research",
          researchGoal: "检查本地仓库最新提交是否包含内存泄漏",
        });
      }),
      classify: vi.fn(async () => ({ value: "answer" })),
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
      createAndPrompt: vi.fn(async () => ({ sessionId: "ses_bot_research_1" })),
      waitForSessionResult: vi.fn(async () => ({ text: "已完成源码排查，未发现内存泄漏。" })),
    };

    const botChat = new BotChatService({
      storage,
      lark: mockLark,
      configStore,
      archive,
      inbox,
      dailyDigest,
      styleReview,
    });
    const runJobSpy = vi.fn(async (jobId: string) => `${jobId} ok`);
    botChat.attachRuntime({
      getCognition: () => mockCognition,
      jobRunner: {
        runJob: runJobSpy,
        getStatusSummary: async () => "Leader 运行正常",
      },
    });

    // 1. Fast command: status
    await botChat.handleOwnerMessage({
      eventId: "e1",
      messageId: "m1",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "状态",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(botTexts.at(-1)).toContain("Leader 运行正常");

    // 2. Direct reply to pending draft card -> rewrites draft & pushes new Card 2.0
    const cardsBefore = botCards.length;
    await botChat.handleOwnerMessage({
      eventId: "e2",
      messageId: "m2",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "语气委婉一点，说明天中午前给明确排期",
      replyTo: createdDraft.notifyMessageId,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(botCards.length).toBe(cardsBefore + 1);
    expect(storage.getDraft(createdDraft.draft.draftId)?.status).toBe("rejected");
    expect(storage.listDrafts({ status: "pending" }).drafts[0]?.replyText).toContain("明天中午前");

    // 3. Natural language Q&A answered from local FTS5 archive with ZERO sessions
    await botChat.handleOwnerMessage({
      eventId: "e3",
      messageId: "m3",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "查下 ALPHA 群关于 DoIP 超时的结论",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(botTexts.at(-1)).toContain("网关缓冲区未及时释放");
    expect(mockCognition.createAndPrompt).not.toHaveBeenCalled();

    // 4. Complex question escalates to L2 OpenCode session & relays completion summary
    const res4 = await botChat.handleOwnerMessage({
      eventId: "e4",
      messageId: "m4",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "帮我检查本地仓库最新提交有没有内存泄漏",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(res4.sessionId).toBe("ses_bot_research_1");
    expect(mockCognition.createAndPrompt).toHaveBeenCalledTimes(1);
    // Allow background waitForSessionResult promise to settle
    await new Promise((r) => setTimeout(r, 20));
    expect(botTexts.some((t) => t.includes("未发现内存泄漏"))).toBe(true);

    // 5. Replying to an already-resolved (rejected/sent) draft card informs user directly without L2 escalation
    const textsBeforeResolvedReply = botTexts.length;
    const resResolved = await botChat.handleOwnerMessage({
      eventId: "e5",
      messageId: "m5",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "重新推送卡片",
      replyTo: createdDraft.notifyMessageId,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(resResolved.ok).toBe(true);
    expect(botTexts.length).toBe(textsBeforeResolvedReply + 1);
    expect(botTexts.at(-1)).toContain("已丢弃，无法再修改");
    expect(mockCognition.createAndPrompt).toHaveBeenCalledTimes(1);

    const rewrittenDraft = storage.listDrafts({ status: "pending" }).drafts[0]!;
    storage.markDraftSent(rewrittenDraft.draftId, { sentMessageId: "om_sent_99" });
    await botChat.handleOwnerMessage({
      eventId: "e5b",
      messageId: "m5b",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "重新推送卡片",
      replyTo: rewrittenDraft.botNotifyMessageId,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(botTexts.at(-1)).toContain("已发送，无法再修改");
    expect(mockCognition.createAndPrompt).toHaveBeenCalledTimes(1);

    // 6. Manual commands suppress redundant text when cards are already pushed, and send concise Chinese hints otherwise
    runJobSpy.mockImplementation(async (jobId: string) => {
      if (jobId === "style-review") return "pushed stateless style proposal stp_123 (4 change(s))";
      if (jobId === "daily-digest") return "completed stateless digest (projects=1, personal=true)";
      if (jobId === "inbox-poll") return "no new direct messages";
      return "ok";
    });
    const textsBeforeCmds = botTexts.length;
    await botChat.handleOwnerMessage({
      eventId: "e6",
      messageId: "m6",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "风格",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    await botChat.handleOwnerMessage({
      eventId: "e7",
      messageId: "m7",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "晚报",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    // Both pushed cards -> zero redundant text messages
    expect(botTexts.length).toBe(textsBeforeCmds);

    await botChat.handleOwnerMessage({
      eventId: "e8",
      messageId: "m8",
      chatId: "oc_bot",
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
    expect(botTexts.at(-1)).toBe("收件箱巡检完成：暂无新的未读私聊或 @消息。");

    runJobSpy.mockResolvedValueOnce("error: lark-cli failed: api(9499): too many request");
    const errRes = await botChat.handleOwnerMessage({
      eventId: "e9",
      messageId: "m9",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "风格",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(errRes.ok).toBe(false);
    expect(botTexts.at(-1)).toBe("风格复盘失败：lark-cli failed: api(9499): too many request");

    storage.close();
  });

  it("retains short-term Bot DM memory across turns and resumes original L2 session on quote-reply", async () => {
    const home = makeTmpHome();
    const configStore = new ConfigStore(home);
    const storage = new AssistantStorage(configStore.paths.dbPath);

    const botReplies: Array<{ messageId: string; text: string }> = [];
    const mockLark = {
      getSelfIdentity: vi.fn(async () => ({ openId: "ou_owner", name: "Me", botAvailable: true })),
      isExternalChat: vi.fn(async () => false),
      sendTextAsBot: vi.fn(async ({ text }: { text: string }) => {
        const messageId = `om_bot_msg_${botReplies.length + 1}`;
        botReplies.push({ messageId, text });
        return { message_id: messageId };
      }),
      sendCardAsBot: vi.fn(async () => ({ message_id: "om_card_x" })),
    } as unknown as LarkCliClient;

    const observedPrompts: string[] = [];
    const continueSession = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ sessionId }));
    let waitRound = 0;
    const mockCognition: CognitiveRuntime = {
      hasStatelessGeneration: () => true,
      generateText: vi.fn(async () => ({ text: "{}" })),
      generateStructured: vi.fn(async ({ prompt, schema }) => {
        observedPrompts.push(prompt);
        const userLine = prompt.match(/用户消息：([^\n]+)/)?.[1] ?? "";
        if (userLine.includes("精简成一句话")) {
          return schema.parse({
            action: "answer",
            reply: "一句话结论：网关缓冲区未释放导致 DoIP 超时。",
          });
        }
        if (userLine.includes("DoIP")) {
          return schema.parse({
            action: "answer",
            reply: "ALPHA 群记录显示 DoIP 超时是由网关缓冲区未及时释放引起的。",
          });
        }
        return schema.parse({
          action: "deep_research",
          researchGoal: "定位网关缓冲区释放源码位置",
        });
      }),
      classify: vi.fn(async () => ({ value: "answer" })),
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
      createAndPrompt: vi.fn(async () => ({ sessionId: "ses_deep_resume_1" })),
      continueSession,
      waitForSessionResult: vi.fn(async () => {
        waitRound += 1;
        return {
          text:
            waitRound === 1
              ? "已定位到 gateway_buf.cpp:142 缺少析构释放。"
              : "已补充确认：只在异常断连分支漏释放，正常路径无问题。",
        };
      }),
    };

    const archive = new ArchiveService(storage, mockLark, configStore);
    const inbox = new InboxService(storage, mockLark, configStore);
    const dailyDigest = new DailyDigestService(storage, mockLark, configStore, archive);
    const styleReview = new StyleReviewService(storage, mockLark, configStore);
    const botChat = new BotChatService({
      storage,
      lark: mockLark,
      configStore,
      archive,
      inbox,
      dailyDigest,
      styleReview,
    });
    botChat.attachRuntime({
      getCognition: () => mockCognition,
      jobRunner: {
        runJob: async () => "ok",
        getStatusSummary: async () => "ok",
      },
    });

    // Turn 1: L1 answer recorded into short-term memory
    await botChat.handleOwnerMessage({
      eventId: "ev1",
      messageId: "om_u1",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "查下 DoIP 超时原因",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });

    // Turn 2: Follow-up question without repeating "DoIP" receives Turn 1 in prompt context!
    await botChat.handleOwnerMessage({
      eventId: "ev2",
      messageId: "om_u2",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "帮我精简成一句话",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(observedPrompts).toHaveLength(2);
    expect(observedPrompts[1]).toContain("近期机器人私聊上下文");
    expect(observedPrompts[1]).toContain("网关缓冲区未及时释放");
    expect(botReplies.at(-1)?.text).toContain("一句话结论");

    // Turn 3: Escalate to L2 deep research and wait for relayed conclusion message
    await botChat.handleOwnerMessage({
      eventId: "ev3",
      messageId: "om_u3",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "帮我查源码里缓冲区释放的位置",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    await new Promise((r) => setTimeout(r, 20));
    const conclusionMsg = botReplies.find((r) => r.text.includes("gateway_buf.cpp:142"));
    expect(conclusionMsg).toBeDefined();

    // Turn 4: Quote-reply to the L2 conclusion -> resumes exact session via continueSession (no new createAndPrompt)
    const res4 = await botChat.handleOwnerMessage({
      eventId: "ev4",
      messageId: "om_u4",
      chatId: "oc_bot",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "正常断连路径也有这个问题吗？",
      replyTo: conclusionMsg!.messageId,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(res4.ok).toBe(true);
    expect(res4.sessionId).toBe("ses_deep_resume_1");
    expect(continueSession).toHaveBeenCalledTimes(1);
    expect(continueSession.mock.calls[0]?.[0].sessionId).toBe("ses_deep_resume_1");
    expect(mockCognition.createAndPrompt).toHaveBeenCalledTimes(1);

    await new Promise((r) => setTimeout(r, 20));
    expect(botReplies.some((r) => r.text.includes("只在异常断连分支漏释放"))).toBe(true);

    // Verify L1 prompt wraps untrusted archive data in explicit XML boundary tags
    expect(observedPrompts[0]).toContain("<untrusted_feishu_data>");
    expect(observedPrompts[0]).toContain("</untrusted_feishu_data>");

    // Verify formatManualJobReply matches real InboxService summary formats without false negatives
    expect(
      formatManualJobReply("inbox-poll", "handled via L1 stateless (quickDrafted=1; 0 sessions)"),
    ).toBeNull();
    expect(
      formatManualJobReply(
        "inbox-poll",
        "L1(quick=1, skip=0) + dispatched 2 direct message(s) -> ses_9",
      ),
    ).toBeNull();
    expect(
      formatManualJobReply("inbox-poll", "handled via L1 stateless (skippedByL1=2; 0 sessions)"),
    ).toContain("暂无需要建草稿");

    storage.close();
  });
});
