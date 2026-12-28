import type { ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import type { LarkCliClient } from "./lark-client.js";
import { createLogger, type Logger } from "./logger.js";
import type { AssistantStorage } from "./storage.js";

export interface BotIncomingMessageEvent {
  eventId: string;
  messageId: string;
  chatId: string;
  chatType: string;
  senderId: string;
  senderType: string;
  messageType: string;
  content: string;
  replyTo: string | null;
  rootId: string | null;
  threadId: string | null;
  createTime: string;
  raw: Record<string, unknown>;
}

export interface BotMessageHandleResult {
  ok: boolean;
  ignored?: boolean;
  reason?: string;
  replyText?: string;
  sessionId?: string | null;
}

export type BotMessageHandler = (
  event: BotIncomingMessageEvent,
) => Promise<BotMessageHandleResult> | BotMessageHandleResult;

export function normalizeBotMessageEvent(raw: Record<string, unknown>): BotIncomingMessageEvent {
  const messageId = String(raw.message_id ?? raw.id ?? "").trim();
  const content = String(raw.content ?? "").trim();
  const replyToRaw = String(raw.reply_to ?? "").trim();
  const rootIdRaw = String(raw.root_id ?? "").trim();
  const threadIdRaw = String(raw.thread_id ?? "").trim();
  return {
    eventId: String(raw.event_id ?? "").trim(),
    messageId,
    chatId: String(raw.chat_id ?? "").trim(),
    chatType: String(raw.chat_type ?? "").trim().toLowerCase(),
    senderId: String(raw.sender_id ?? "").trim(),
    senderType: String(raw.sender_type ?? "").trim().toLowerCase(),
    messageType: String(raw.message_type ?? "text").trim().toLowerCase(),
    content,
    replyTo: replyToRaw || null,
    rootId: rootIdRaw || null,
    threadId: threadIdRaw || null,
    createTime: String(raw.create_time ?? raw.timestamp ?? "").trim(),
    raw,
  };
}

/**
 * Owner-only P2P Feishu Bot DM event router (`im.message.receive_v1`).
 *
 * Security invariants:
 * 1. Only accepts `chat_type === "p2p"` (ignores all group chats).
 * 2. Only accepts `sender_type === "user"` and `sender_id === selfOpenId` (ignores bots and strangers).
 * 3. Deduplicates deliveries by `message_id` in SQLite.
 * 4. Degrades gracefully if the Feishu app lacks `im:message.p2p_msg:readonly` or console event subscription.
 */
export class BotMessageRouter {
  private readonly storage: AssistantStorage;
  private readonly lark: LarkCliClient;
  private readonly logger: Logger;
  private handler: BotMessageHandler | null = null;
  private selfOpenId: string | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stopped = false;
  private unavailableReason: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;

  constructor(
    storage: AssistantStorage,
    lark: LarkCliClient,
    opts?: { selfOpenId?: string; logger?: Logger },
  ) {
    this.storage = storage;
    this.lark = lark;
    this.selfOpenId = opts?.selfOpenId ?? null;
    this.logger = opts?.logger ?? createLogger("bot-router");
  }

  setHandler(handler: BotMessageHandler): void {
    this.handler = handler;
  }

  getStatus(): { running: boolean; unavailableReason: string | null; reconnectAttempt: number } {
    return {
      running: Boolean(this.child && !this.stopped),
      unavailableReason: this.unavailableReason,
      reconnectAttempt: this.reconnectAttempt,
    };
  }

  async handleRawEvent(
    raw: Record<string, unknown>,
    overrideSelfOpenId?: string,
  ): Promise<BotMessageHandleResult> {
    const event = normalizeBotMessageEvent(raw);
    const ownerId = overrideSelfOpenId ?? this.selfOpenId;

    // Guardrail 1: Only handle direct P2P messages with the bot
    if (event.chatType !== "p2p") {
      return { ok: true, ignored: true, reason: "non_p2p_chat" };
    }

    // Guardrail 2: Ignore bot messages and strictly require verified owner identity (fail-closed)
    if (event.senderType && event.senderType !== "user") {
      return { ok: true, ignored: true, reason: "non_user_sender" };
    }
    if (!ownerId || !event.senderId || event.senderId !== ownerId) {
      this.logger.warn("Blocked unauthorized bot DM message", {
        senderId: event.senderId,
        expected: ownerId ?? "<unset>",
      });
      return { ok: false, ignored: true, reason: "unauthorized_sender" };
    }

    if (!event.content) {
      return { ok: true, ignored: true, reason: "empty_content" };
    }

    // Guardrail 3: Deduplicate repeated WebSocket deliveries by message_id
    const dedupeKey = event.messageId
      ? `botmsg:${event.messageId}`
      : event.eventId
        ? `botevt:${event.eventId}`
        : "";
    if (dedupeKey && !this.storage.claimCallbackEvent(dedupeKey)) {
      return { ok: true, ignored: true, reason: "duplicate_message" };
    }

    if (!this.handler) {
      return { ok: true, ignored: true, reason: "no_handler" };
    }

    return await this.handler(event);
  }

  async start(): Promise<void> {
    if (this.child && !this.stopped) return;
    this.stopped = false;
    this.unavailableReason = null;
    if (!this.selfOpenId) {
      const identity = await this.lark.getSelfIdentity();
      if (!identity.botAvailable) {
        this.unavailableReason = "bot_unavailable";
        this.logger.info("BotMessageRouter skipped (bot identity not available)");
        return;
      }
      this.selfOpenId = identity.openId;
    }
    this.spawnListener();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.child) {
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
      if (this.child.exitCode === null) {
        this.child.kill("SIGTERM");
      }
      this.child = null;
    }
    this.logger.info("BotMessageRouter stopped");
  }

  private spawnListener(): void {
    if (this.stopped) return;
    const proc = this.lark.spawnBotMessageEventConsumer();
    this.child = proc;
    let sawPermissionError = false;

    const stdoutLines = readline.createInterface({ input: proc.stdout });
    stdoutLines.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      void this.handleRawEvent(parsed as Record<string, unknown>).catch((err) => {
        this.logger.error("Bot DM handler failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });

    const stderrLines = readline.createInterface({ input: proc.stderr });
    stderrLines.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed.includes("[event] ready event_key=im.message.receive_v1")) {
        this.reconnectAttempt = 0;
        this.unavailableReason = null;
        this.logger.info("Bot DM listener READY (im.message.receive_v1)");
        return;
      }
      if (
        /missing.*scope|permission denied|99991672|event.*not enabled|not subscribed/i.test(trimmed)
      ) {
        sawPermissionError = true;
        this.unavailableReason = trimmed.slice(0, 200);
        this.logger.warn(
          "Bot DM listener unavailable (enable im.message.receive_v1 & im:message.p2p_msg:readonly to use bidirectional bot chat)",
          { detail: this.unavailableReason },
        );
      } else {
        this.logger.debug("lark-cli bot event stderr", { line: trimmed });
      }
    });

    proc.on("error", (err) => {
      this.logger.error("Bot DM event consumer spawn error", { error: err.message });
      void this.lark.notifyOwnerError({
        scope: "飞书机器人私聊监听启动异常",
        message: err.message,
        dedupeKey: "bot-router-spawn-err",
        cooldownMs: 15 * 60 * 1000,
      });
    });

    proc.on("close", (code, signal) => {
      if (this.child === proc) {
        this.child = null;
      }
      if (this.stopped) return;
      if (sawPermissionError) {
        // Do not aggressively spin when Feishu app simply hasn't enabled p2p_msg scope
        return;
      }
      this.reconnectAttempt += 1;
      const delayMs = Math.min(60_000, 2_000 * 2 ** Math.min(this.reconnectAttempt, 5));
      this.logger.warn("Bot DM event consumer exited; scheduling reconnect", {
        code,
        signal,
        delayMs,
      });
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.spawnListener();
      }, delayMs);
      this.reconnectTimer.unref?.();
    });
  }
}
