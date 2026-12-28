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
import { BotChatService } from "../src/modules/bot-chat/service.js";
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
        if (prompt.includes("DoIP")) {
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
});
