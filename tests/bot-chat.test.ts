import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { BotMessageRouter } from "../src/core/bot-router.js";
import type { LarkCliClient } from "../src/core/lark-client.js";
import { AssistantStorage } from "../src/core/storage.js";
import { BotChatService, formatManualJobReply } from "../src/modules/bot-chat/service.js";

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

describe("Owner-Only BotChat Quick Commands (BotMessageRouter + BotChatService)", () => {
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

  it("handles all 0-token quick commands and directs free-form chat to OpenCode", async () => {
    const home = makeTmpHome();
    const configStore = new ConfigStore(home);
    const storage = new AssistantStorage(configStore.paths.dbPath);

    const botTexts: string[] = [];
    const mockLark = {
      getSelfIdentity: vi.fn(async () => ({ openId: "ou_owner", name: "Me", botAvailable: true })),
      sendTextAsBot: vi.fn(async ({ text }: { text: string }) => {
        botTexts.push(text);
        return { message_id: `om_bot_txt_${botTexts.length}` };
      }),
    } as unknown as LarkCliClient;

    storage.createDraft({
      messageId: "om_orig_1",
      chatId: "oc_bob",
      chatType: "p2p",
      chatName: "Bob",
      senderId: "ou_bob",
      senderName: "Bob",
      originalContent: "周三发版来得及吗？",
      messageAppLink: "",
      analysis: "询问排期",
      suggestedTasks: [],
      replyText: "来不及，排不过来。",
      replyInThread: false,
    });

    const botChat = new BotChatService({
      storage,
      lark: mockLark,
    });

    const runJob = vi.fn(async (jobId: string, arg?: string) => {
      if (jobId === "inbox-poll") return "no new direct messages";
      if (jobId === "daily-digest") {
        if (arg === "2026-12-20") return "error: lark-cli timeout";
        return "completed stateless digest (projects=1, personal=true)";
      }
      if (jobId === "style-review") return "insufficient samples (only 2 outgoing replies)";
      return "ok";
    });
    const runSmokeTest = vi.fn(async (opts?: { sendCards?: boolean; dateLabel?: string }) =>
      `【冒烟测试】sendCards=${opts?.sendCards} date=${opts?.dateLabel ?? "today"}`,
    );

    botChat.attachRuntime({
      jobRunner: {
        runJob,
        getStatusSummary: async () => "【飞书助理状态】在线",
        runSmokeTest,
      },
    });

    const sendOwner = (messageId: string, content: string) =>
      botChat.handleOwnerMessage({
        eventId: `ev_${messageId}`,
        messageId,
        chatId: "oc_bot_dm",
        chatType: "p2p",
        senderId: "ou_owner",
        senderType: "user",
        messageType: "text",
        content,
        replyTo: null,
        rootId: null,
        threadId: null,
        createTime: "",
        raw: {},
      });

    // 1. help / status / drafts
    await sendOwner("om_help", "help");
    expect(botTexts.at(-1)).toContain("飞书个人助理快捷指令");
    expect(botTexts.at(-1)).toContain("OpenCode");

    await sendOwner("om_status", "状态");
    expect(botTexts.at(-1)).toContain("【飞书助理状态】在线");

    await sendOwner("om_drafts", "草稿");
    expect(botTexts.at(-1)).toContain("当前共有 1 条待审批草稿");
    expect(botTexts.at(-1)).toContain("Bob");

    // 2. Manual jobs (triage / digest / style / error)
    await sendOwner("om_triage", "巡检");
    expect(runJob).toHaveBeenCalledWith("inbox-poll");
    expect(botTexts.at(-1)).toContain("暂无新的未读私聊");

    const countBeforeDigest = botTexts.length;
    await sendOwner("om_digest", "晚报");
    expect(runJob).toHaveBeenCalledWith("daily-digest", undefined);
    // Card already pushed -> no redundant plain text noise
    expect(botTexts.length).toBe(countBeforeDigest);

    const errRes = await sendOwner("om_digest_err", "晚报 2026-12-20");
    expect(errRes.ok).toBe(false);
    expect(botTexts.at(-1)).toContain("每日晚报失败：lark-cli timeout");

    await sendOwner("om_style", "风格");
    expect(botTexts.at(-1)).toContain("近期有效样本不足");

    // 3. smoke command with flags & optional date
    await sendOwner("om_smoke", "冒烟 只读 2026-12-25");
    expect(runSmokeTest).toHaveBeenCalledWith({ sendCards: false, dateLabel: "2026-12-25" });
    expect(botTexts.at(-1)).toContain("sendCards=false");

    // 4. Non-command free-form text returns deterministic 0-token guidance back to OpenCode
    const freeRes = await sendOwner("om_free", "帮我查下上周网关超时怎么解决的");
    expect(freeRes.ok).toBe(true);
    expect(botTexts.at(-1)).toContain("仅支持快捷指令");
    expect(botTexts.at(-1)).toContain("OpenCode");

    // 5. formatManualJobReply covers real InboxService summary formats cleanly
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
