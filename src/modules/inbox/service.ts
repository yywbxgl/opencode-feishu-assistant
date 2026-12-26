import type { ConfigStore } from "../../config/store.js";
import type { CardActionRouter, CardCallbackEvent } from "../../core/card-router.js";
import {
  buildAtAllNoticeCard,
  buildPendingApprovalCard,
  buildResolvedDraftCard,
} from "../../core/card-templates.js";
import type { LarkCliClient } from "../../core/lark-client.js";
import { createLogger, type Logger } from "../../core/logger.js";
import type { AssistantStorage, DraftRecord } from "../../core/storage.js";
import {
  buildTriageSessionTitle,
  hasSelfReplyAfter,
  isAtAllOnly,
  isMessageFromBot,
  normalizeIncomingMessage,
  type IncomingFeishuMessage,
} from "./filters.js";
import { buildTriagePrompt } from "./prompt.js";

export interface PollInboxResult {
  ok: boolean;
  messages: IncomingFeishuMessage[];
  atAllMessages: IncomingFeishuMessage[];
  directMessages: IncomingFeishuMessage[];
  skippedCounts: {
    self: number;
    bot: number;
    duplicate: number;
    readByMe: number;
    repliedByMe: number;
    atAllFiltered: number;
  };
  cursorUsed: string;
}

export interface SessionLauncher {
  createAndPrompt(params: {
    title: string;
    directory?: string;
    agent: string;
    taskType?: "triage" | "digest" | "style";
    model?: string;
    promptBuilder: (sessionId: string) => string;
  }): Promise<{ sessionId: string }>;
}

export class InboxService {
  private readonly storage: AssistantStorage;
  private readonly lark: LarkCliClient;
  private readonly configStore: ConfigStore;
  private readonly logger: Logger;

  constructor(
    storage: AssistantStorage,
    lark: LarkCliClient,
    configStore: ConfigStore,
    opts?: { logger?: Logger },
  ) {
    this.storage = storage;
    this.lark = lark;
    this.configStore = configStore;
    this.logger = opts?.logger ?? createLogger("inbox");
  }

  async pollInbox(opts?: {
    lookbackMinutes?: number;
    ignoreCursor?: boolean;
    advanceCursor?: boolean;
  }): Promise<PollInboxResult> {
    const config = this.configStore.load();
    const cfg = config.modules.inbox;
    const identity = await this.lark.getSelfIdentity();

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const savedCursor = opts?.ignoreCursor ? null : this.storage.getKv("poll_cursor_iso");
    const lookbackMinutes = opts?.lookbackMinutes ?? cfg.lookbackMinutes;
    const overlapMs = (cfg.cursorOverlapSeconds ?? 180) * 1000;

    let startIso: string;
    if (savedCursor) {
      const savedMs = Date.parse(savedCursor);
      startIso = Number.isFinite(savedMs)
        ? new Date(savedMs - overlapMs).toISOString()
        : savedCursor;
    } else {
      startIso = new Date(nowMs - lookbackMinutes * 60 * 1000).toISOString();
    }

    const rawCandidates: Array<{ raw: Record<string, unknown>; source: "p2p" | "at_me" }> = [];

    if (cfg.includeP2p) {
      const p2p = await this.lark.searchMessages({
        chatType: "p2p",
        startIso,
        excludeBots: !cfg.includeBots,
        pageSize: 30,
      });
      for (const m of p2p) rawCandidates.push({ raw: m, source: "p2p" });
    }

    if (cfg.includeAtMe) {
      const atMe = await this.lark.searchMessages({
        isAtMe: true,
        startIso,
        excludeBots: !cfg.includeBots,
        pageSize: 30,
      });
      for (const m of atMe) rawCandidates.push({ raw: m, source: "at_me" });
    }

    const skippedCounts = {
      self: 0,
      bot: 0,
      duplicate: 0,
      readByMe: 0,
      repliedByMe: 0,
      atAllFiltered: 0,
    };

    // Deduplicate across P2P and @me queries by message_id
    const uniqueCandidates = new Map<string, IncomingFeishuMessage>();
    for (const { raw, source } of rawCandidates) {
      const messageId = String(raw.message_id ?? "").trim();
      if (!messageId) continue;

      const sender = (raw.sender && typeof raw.sender === "object"
        ? raw.sender
        : {}) as Record<string, unknown>;
      if (String(sender.id ?? "") === identity.openId) {
        skippedCounts.self += 1;
        continue;
      }
      if (!cfg.includeBots && isMessageFromBot(raw)) {
        skippedCounts.bot += 1;
        continue;
      }
      if (this.storage.isMessageProcessed(messageId)) {
        skippedCounts.duplicate += 1;
        continue;
      }

      let triggerReason: IncomingFeishuMessage["triggerReason"] = source;
      if (source === "at_me" && isAtAllOnly(raw, identity.openId, identity.userName)) {
        if (!cfg.includeAtAll) {
          skippedCounts.atAllFiltered += 1;
          continue;
        }
        triggerReason = "at_all";
      }

      const normalized = normalizeIncomingMessage(raw, triggerReason);
      if (!normalized) continue;
      const existing = uniqueCandidates.get(messageId);
      // Prefer direct trigger over at_all if somehow seen twice
      if (!existing || existing.triggerReason === "at_all") {
        uniqueCandidates.set(messageId, normalized);
      }
    }

    let candidates = Array.from(uniqueCandidates.values()).sort(
      (a, b) => a.createTimeMs - b.createTimeMs,
    );

    // Anti-noise filter 1: skip messages already read by the user
    if (cfg.skipReadByMe && candidates.length > 0) {
      try {
        const readStatus = await this.lark.getMessagesReadStatus(
          candidates.map((c) => c.messageId),
        );
        const unread: IncomingFeishuMessage[] = [];
        for (const msg of candidates) {
          if (readStatus[msg.messageId]) {
            skippedCounts.readByMe += 1;
            if (opts?.advanceCursor ?? true) {
              this.storage.markMessageProcessed({
                messageId: msg.messageId,
                chatId: msg.chatId,
                chatType: msg.chatType,
                senderId: msg.senderId,
                senderName: msg.senderName,
                createTime: msg.createTime,
                status: "skipped_read",
              });
            }
          } else {
            unread.push(msg);
          }
        }
        candidates = unread;
      } catch (err) {
        this.logger.warn("Read-status batch check failed; continuing without read filter", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Anti-noise filter 2: skip messages where user already replied after it
    if (cfg.skipRepliedByMe && candidates.length > 0) {
      const chatCache = new Map<string, Record<string, unknown>[]>();
      const unreplied: IncomingFeishuMessage[] = [];

      for (const msg of candidates) {
        if (msg.triggerReason === "at_all") {
          unreplied.push(msg);
          continue;
        }
        let recent = chatCache.get(msg.chatId);
        if (!recent) {
          try {
            recent = await this.lark.listChatMessages({
              chatId: msg.chatId,
              order: "desc",
              pageSize: 15,
            });
          } catch {
            recent = [];
          }
          chatCache.set(msg.chatId, recent);
        }
        if (hasSelfReplyAfter(recent, identity.openId, msg.messageId, msg.createTimeMs)) {
          skippedCounts.repliedByMe += 1;
          if (opts?.advanceCursor ?? true) {
            this.storage.markMessageProcessed({
              messageId: msg.messageId,
              chatId: msg.chatId,
              chatType: msg.chatType,
              senderId: msg.senderId,
              senderName: msg.senderName,
              createTime: msg.createTime,
              status: "skipped_replied",
            });
          }
        } else {
          unreplied.push(msg);
        }
      }
      candidates = unreplied;
    }

    const limited = candidates.slice(0, cfg.maxMessagesPerPoll);
    const hasRemaining = candidates.length > limited.length;
    const shouldAdvance = opts?.advanceCursor ?? true;

    if (shouldAdvance) {
      for (const msg of limited) {
        this.storage.markMessageProcessed({
          messageId: msg.messageId,
          chatId: msg.chatId,
          chatType: msg.chatType,
          senderId: msg.senderId,
          senderName: msg.senderName,
          createTime: msg.createTime,
          status: "dispatched",
        });
      }
      if (!hasRemaining) {
        this.storage.setKv("poll_cursor_iso", nowIso);
      } else if (!savedCursor) {
        // Pin initial lookback start so remaining backlog messages stay inside the window next poll
        this.storage.setKv("poll_cursor_iso", startIso);
      }
    }

    const atAllMessages = limited.filter((m) => m.triggerReason === "at_all");
    const directMessages = limited.filter((m) => m.triggerReason !== "at_all");

    return {
      ok: true,
      messages: limited,
      atAllMessages,
      directMessages,
      skippedCounts,
      cursorUsed: startIso,
    };
  }

  async getMessageContext(params: {
    chatId: string;
    threadId?: string | null;
    limit?: number;
  }): Promise<{
    chatMessages: Record<string, unknown>[];
    threadMessages: Record<string, unknown>[];
  }> {
    const chatMessages = await this.lark.listChatMessages({
      chatId: params.chatId,
      order: "desc",
      pageSize: params.limit ?? 12,
    });

    let threadMessages: Record<string, unknown>[] = [];
    if (params.threadId) {
      try {
        threadMessages = await this.lark.listThreadMessages({
          threadId: params.threadId,
          pageSize: params.limit ?? 12,
        });
      } catch (err) {
        this.logger.warn("Failed to fetch thread messages", {
          threadId: params.threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { chatMessages: chatMessages.reverse(), threadMessages };
  }

  async createAndPushDraft(params: {
    messageId: string;
    chatId: string;
    chatType: "p2p" | "group";
    chatName: string;
    senderId: string;
    senderName: string;
    originalContent: string;
    messageAppLink?: string;
    analysis: string;
    suggestedTasks?: string[];
    replyText: string;
    replyInThread?: boolean;
    analysisSessionId?: string | null;
    isExternal?: boolean;
    notifySelfViaBot?: boolean;
  }): Promise<{ draft: DraftRecord; notifyMessageId: string | null }> {
    const isExternal =
      params.isExternal !== undefined
        ? params.isExternal
        : await this.lark.isExternalChat(params.chatId);

    let draft = this.storage.createDraft({
      messageId: params.messageId,
      chatId: params.chatId,
      chatType: params.chatType,
      chatName: params.chatName,
      senderId: params.senderId,
      senderName: params.senderName,
      originalContent: params.originalContent,
      messageAppLink: params.messageAppLink ?? "",
      analysis: params.analysis,
      suggestedTasks: params.suggestedTasks ?? [],
      replyText: params.replyText,
      replyInThread: params.replyInThread ?? false,
      analysisSessionId: params.analysisSessionId ?? null,
      isExternal,
    });

    let notifyMessageId: string | null = null;
    if (params.notifySelfViaBot ?? true) {
      const identity = await this.lark.getSelfIdentity();
      if (identity.botAvailable) {
        const card = buildPendingApprovalCard(draft);
        const sent = await this.lark.sendCardAsBot({
          userId: identity.openId,
          card,
          idempotencyKey: `draft-card-${draft.draftId}`,
        });
        notifyMessageId = sent.message_id ? String(sent.message_id) : null;
        draft = this.storage.attachDraftNotifyMessage(draft.draftId, notifyMessageId);
      }
    }

    return { draft, notifyMessageId };
  }

  async pushAtAllNotice(msg: IncomingFeishuMessage): Promise<{ ok: boolean; messageId: string | null }> {
    const identity = await this.lark.getSelfIdentity();
    if (!identity.botAvailable) {
      return { ok: false, messageId: null };
    }
    const card = buildAtAllNoticeCard({
      chatName: msg.chatName,
      senderName: msg.senderName,
      createTime: msg.createTime,
      content: msg.content,
      messageAppLink: msg.messageAppLink,
    });
    const sent = await this.lark.sendCardAsBot({
      userId: identity.openId,
      card,
      idempotencyKey: `at-all-notice-${msg.messageId}`,
    });
    return { ok: true, messageId: sent.message_id ? String(sent.message_id) : null };
  }

  /**
   * Register draft approval (`send` / `draft:send` / `draft:reject`) handlers on CardActionRouter.
   * This is the ONLY code path permitted to invoke `lark.replyAsUser`.
   */
  registerCardHandlers(cardRouter: CardActionRouter): void {
    const resolveDraft = (event: CardCallbackEvent): DraftRecord | null => {
      const explicitId =
        typeof event.actionValue.draft_id === "string" ? event.actionValue.draft_id : "";
      const fromName = event.actionName.includes("__")
        ? event.actionName.split("__", 2)[1] ?? ""
        : "";
      const draftId = explicitId || (fromName.startsWith("drf_") ? fromName : "");
      if (draftId) {
        const found = this.storage.getDraft(draftId);
        if (found) return found;
      }
      if (event.messageId) {
        return this.storage.getDraftByNotifyMessageId(event.messageId);
      }
      return null;
    };

    const handleSend = async (event: CardCallbackEvent) => {
      const draft = resolveDraft(event);
      if (!draft) {
        return { ok: false, ignored: true, reason: "draft_not_found" };
      }
      if (draft.status !== "pending") {
        return {
          ok: true,
          action: "draft:send",
          updatedCard: buildResolvedDraftCard(
            draft,
            "该草稿此前已处理，已同步最新状态（未重复发送）。",
          ),
        };
      }
      const editedText = String(event.formValue.reply_text ?? "").trim();
      const finalText = editedText || draft.replyText;

      const sentInfo = await this.lark.replyAsUser({
        messageId: draft.messageId,
        text: finalText,
        replyInThread: draft.replyInThread,
        idempotencyKey: `send-${draft.draftId}`,
      });

      const updated = this.storage.markDraftSent(draft.draftId, {
        sentMessageId: sentInfo.message_id ? String(sentInfo.message_id) : null,
        finalReplyText: finalText,
      });

      return {
        ok: true,
        action: "draft:send",
        updatedCard: buildResolvedDraftCard(updated),
        meta: { draftId: updated.draftId, sentMessageId: updated.sentMessageId },
      };
    };

    const handleReject = async (event: CardCallbackEvent) => {
      const draft = resolveDraft(event);
      if (!draft) {
        return { ok: false, ignored: true, reason: "draft_not_found" };
      }
      if (draft.status !== "pending") {
        return {
          ok: true,
          action: "draft:reject",
          updatedCard: buildResolvedDraftCard(draft, "该草稿此前已处理，已同步最新状态。"),
        };
      }
      const updated = this.storage.markDraftRejected(draft.draftId);
      return {
        ok: true,
        action: "draft:reject",
        updatedCard: buildResolvedDraftCard(updated),
        meta: { draftId: updated.draftId },
      };
    };

    cardRouter.registerAction("draft:send", handleSend);
    cardRouter.registerAction("send", handleSend);
    cardRouter.registerAction("draft:reject", handleReject);
  }

  /**
   * Unified 0-token poll cycle invoked by AssistantScheduler:
   * - Pushes @all announcements directly with 0 LLM tokens
   * - Spawns an independent top-level OpenCode session (`feishu-assistant`) only for direct P2P / @me messages
   */
  async runPollCycle(launcher: SessionLauncher): Promise<{
    summary: string;
    atAllPushed: number;
    sessionId: string | null;
  }> {
    const poll = await this.pollInbox({ advanceCursor: true });

    let atAllPushed = 0;
    for (const msg of poll.atAllMessages) {
      const pushed = await this.pushAtAllNotice(msg);
      if (pushed.ok) atAllPushed += 1;
    }

    if (poll.directMessages.length === 0) {
      return {
        summary: atAllPushed > 0 ? `pushed ${atAllPushed} @all notice(s)` : "no new direct messages",
        atAllPushed,
        sessionId: null,
      };
    }

    const config = this.configStore.load();
    const title = buildTriageSessionTitle(poll.directMessages);
    const { sessionId } = await launcher.createAndPrompt({
      title,
      directory: config.runtime.sessionDirectory,
      agent: "feishu-assistant",
      taskType: "triage",
      model: config.runtime.model,
      promptBuilder: (sid) =>
        buildTriagePrompt({
          messages: poll.directMessages,
          analysisSessionId: sid,
          config,
        }),
    });

    return {
      summary: `dispatched ${poll.directMessages.length} direct message(s) -> ${sessionId}`,
      atAllPushed,
      sessionId,
    };
  }
}
