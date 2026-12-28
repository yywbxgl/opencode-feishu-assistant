import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateFeishuCard20 } from "../src/core/card-validator.js";
import { acquireSharedRuntime } from "../src/core/coordinator.js";
import { LarkCliClient } from "../src/core/lark-client.js";
import { createOpenCodeCognitiveRuntime } from "../src/opencode/launcher.js";

describe("In-Plugin End-to-End Smoke Suite (Bot DM + Tool + Live Dry-Run Callbacks)", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    vi.restoreAllMocks();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function mockOfflineLark() {
    const pushedCards: Array<{ userId: string; card: Record<string, unknown> }> = [];
    const botTexts: string[] = [];
    const replyAsUser = vi.fn(async () => ({ message_id: "should_never_happen" }));
    const updateInteractiveCard = vi.fn(async () => ({}));

    vi.spyOn(LarkCliClient.prototype, "getSelfIdentity").mockResolvedValue({
      openId: "ou_owner",
      userName: "Owner",
      appId: "cli_smoke",
      botAvailable: true,
    });
    vi.spyOn(LarkCliClient.prototype, "listFeedGroups").mockResolvedValue([
      { groupId: "ofg_1", name: "ALPHA", type: "normal" },
    ]);
    vi.spyOn(LarkCliClient.prototype, "listFeedGroupItems").mockResolvedValue([
      { chatId: "oc_alpha", chatName: "ALPHA 核心群", feedType: "chat", updateTimeMs: Date.now() },
    ]);
    vi.spyOn(LarkCliClient.prototype, "listChatMessages").mockResolvedValue([
      {
        message_id: "om_arch_1",
        sender: { id: "ou_dev", name: "Dev", sender_type: "user" },
        msg_type: "text",
        create_time: "2026-12-28T09:00:00Z",
        content: "ALPHA 网关压测指标已达标",
      },
    ]);
    vi.spyOn(LarkCliClient.prototype, "searchMessages").mockResolvedValue([
      {
        message_id: "om_sent_1",
        chat_id: "oc_alpha",
        chat_type: "group",
        chat_name: "ALPHA 核心群",
        sender: { id: "ou_owner", name: "Owner", sender_type: "user" },
        msg_type: "text",
        create_time: "2026-12-28T10:00:00+08:00",
        content: "已完成 SOMEIP 路由排查和 SOMEIP 压测报告",
      },
    ]);
    vi.spyOn(LarkCliClient.prototype, "getMessagesReadStatus").mockResolvedValue({});
    vi.spyOn(LarkCliClient.prototype, "mgetMessages").mockResolvedValue([]);
    vi.spyOn(LarkCliClient.prototype, "searchMeetings").mockResolvedValue([]);
    vi.spyOn(LarkCliClient.prototype, "sendCardAsBot").mockImplementation(async ({ userId, card }) => {
      expect(validateFeishuCard20(card)).toEqual([]);
      pushedCards.push({ userId, card });
      return { message_id: `om_smoke_card_${pushedCards.length}` };
    });
    vi.spyOn(LarkCliClient.prototype, "sendTextAsBot").mockImplementation(async ({ text }) => {
      botTexts.push(text);
      return { message_id: `om_smoke_txt_${botTexts.length}` };
    });
    vi.spyOn(LarkCliClient.prototype, "replyAsUser").mockImplementation(replyAsUser);
    vi.spyOn(LarkCliClient.prototype, "updateInteractiveCard").mockImplementation(
      updateInteractiveCard,
    );

    return { pushedCards, botTexts, replyAsUser, updateInteractiveCard };
  }

  it("runs isolated 9-step smoke via Bot DM '冒烟', pushes 3 owner-only cards, and handles live callbacks strictly in Dry-Run", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-smoke-unit-"));
    tempDirs.push(homeDir);
    const { pushedCards, botTexts, replyAsUser, updateInteractiveCard } = mockOfflineLark();

    const ctx = {
      location: { directory: "/mock/repo" },
      session: { create: vi.fn(), prompt: vi.fn() },
      experimental: {
        generate: {
          text: vi.fn(async () => ({ text: '{"ok": true}' })),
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

    vi.spyOn(runtime.cardRouter, "isRunning").mockReturnValue(true);
    vi.spyOn(runtime.botRouter, "getStatus").mockReturnValue({
      running: true,
      unavailableReason: null,
      reconnectAttempt: 0,
    });

    // Ensure real STYLE.md baseline exists before smoke
    const styleBefore = runtime.memoryFiles.readStyleMarkdown();

    // 1. Trigger via Bot DM "冒烟" (defaults to sendCards=true + L1 probe + live router check)
    const botRes = await runtime.botChat.handleOwnerMessage({
      eventId: "ev_smoke_dm_1",
      messageId: "om_smoke_dm_1",
      chatId: "oc_bot_dm",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "冒烟",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });

    expect(botRes.ok).toBe(true);
    expect(pushedCards).toHaveLength(3); // Draft + Recap + Style
    expect(pushedCards.every((c) => c.userId === "ou_owner")).toBe(true);
    expect(botTexts).toHaveLength(1);
    expect(botTexts[0]).toContain("飞书助理端到端冒烟报告");
    expect(botTexts[0]).toContain("全部通过");
    expect(botTexts[0]).toContain("Dry-Run");

    // Real SQLite drafts & archive & STYLE.md MUST remain completely untouched!
    expect(runtime.storage.listDrafts({ status: "all" }).total).toBe(0);
    expect(runtime.storage.getSummaryStats().archivedMessages).toBe(0);
    expect(runtime.memoryFiles.readStyleMarkdown()).toBe(styleBefore);

    // 2. Click "Confirm Send" on the smoke draft card through REAL CardActionRouter -> strict Dry-Run!
    const draftCardJson = JSON.stringify(pushedCards[0]!.card);
    const smokeDraftId = draftCardJson.match(/drf_smoke_[a-z0-9_]+/)?.[0];
    expect(smokeDraftId).toBeDefined();

    // Stranger clicking smoke card must still be blocked fail-closed
    const strangerClick = await runtime.cardRouter.handleRawEvent(
      {
        event_id: "evt_smoke_stranger",
        operator_id: "ou_stranger",
        token: "tok_bad",
        action_name: `send__${smokeDraftId}`,
        form_value: JSON.stringify({ reply_text: "hack" }),
      },
      "ou_owner",
    );
    expect(strangerClick.ok).toBe(false);
    expect(strangerClick.reason).toBe("unauthorized_operator");

    // Owner clicking smoke draft card -> Dry-Run updates card in-place, NEVER calls replyAsUser!
    const draftClick = await runtime.cardRouter.handleRawEvent(
      {
        event_id: "evt_smoke_draft_send",
        operator_id: "ou_owner",
        token: "tok_smoke_draft",
        action_name: `send__${smokeDraftId}`,
        form_value: JSON.stringify({ reply_text: "编辑后的演练正文" }),
      },
      "ou_owner",
    );
    expect(draftClick.ok).toBe(true);
    expect(draftClick.action).toBe("smoke:send:dry-run");
    expect(replyAsUser).not.toHaveBeenCalled();
    expect(updateInteractiveCard).toHaveBeenCalledTimes(1);
    expect(validateFeishuCard20(draftClick.updatedCard!)).toEqual([]);
    expect(JSON.stringify(draftClick.updatedCard)).toContain("Dry-Run 拦截");

    // 3. Click "Apply" on the smoke style card -> Dry-Run updates card in-place, NEVER modifies real STYLE.md!
    const styleCardJson = JSON.stringify(pushedCards[2]!.card);
    const smokeProposalId = styleCardJson.match(/stp_smoke_[a-z0-9_]+/)?.[0];
    expect(smokeProposalId).toBeDefined();

    const styleClick = await runtime.cardRouter.handleRawEvent(
      {
        event_id: "evt_smoke_style_apply",
        operator_id: "ou_owner",
        token: "tok_smoke_style",
        action_name: `style_apply__${smokeProposalId}`,
        form_value: JSON.stringify({ chg_smoke_1: true }),
      },
      "ou_owner",
    );
    expect(styleClick.ok).toBe(true);
    expect(styleClick.action).toBe("smoke:style_apply:dry-run");
    expect(validateFeishuCard20(styleClick.updatedCard!)).toEqual([]);
    expect(JSON.stringify(styleClick.updatedCard)).toContain("未修改真实 STYLE.md");
    expect(runtime.memoryFiles.readStyleMarkdown()).toBe(styleBefore);

    // 4. Bot DM "冒烟 只读" runs without pushing any cards
    const cardsBeforeReadOnly = pushedCards.length;
    const readOnlyRes = await runtime.botChat.handleOwnerMessage({
      eventId: "ev_smoke_dm_ro",
      messageId: "om_smoke_dm_ro",
      chatId: "oc_bot_dm",
      chatType: "p2p",
      senderId: "ou_owner",
      senderType: "user",
      messageType: "text",
      content: "冒烟 只读",
      replyTo: null,
      rootId: null,
      threadId: null,
      createTime: "",
      raw: {},
    });
    expect(readOnlyRes.ok).toBe(true);
    expect(pushedCards.length).toBe(cardsBeforeReadOnly);
  });
});
