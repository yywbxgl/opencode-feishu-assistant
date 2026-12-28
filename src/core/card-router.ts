import type { ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import type { LarkCliClient } from "./lark-client.js";
import { createLogger, type Logger } from "./logger.js";
import type { AssistantStorage } from "./storage.js";

export interface CardCallbackEvent {
  eventId: string;
  operatorId: string;
  token: string;
  messageId: string;
  actionTag: string;
  actionName: string;
  actionValue: Record<string, unknown>;
  formValue: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export interface CardActionResult {
  ok: boolean;
  ignored?: boolean;
  reason?: string;
  action?: string;
  updatedCard?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export type CardActionHandler = (
  event: CardCallbackEvent,
) => Promise<CardActionResult> | CardActionResult;

export type CardActionInterceptor = (
  actionKey: string,
  event: CardCallbackEvent,
) => Promise<CardActionResult | null> | CardActionResult | null;

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function normalizeCardEvent(raw: Record<string, unknown>): CardCallbackEvent {
  return {
    eventId: String(raw.event_id ?? ""),
    operatorId: String(raw.operator_id ?? ""),
    token: String(raw.token ?? ""),
    messageId: String(raw.message_id ?? ""),
    actionTag: String(raw.action_tag ?? ""),
    actionName: String(raw.action_name ?? ""),
    actionValue: parseJsonObject(raw.action_value),
    formValue: parseJsonObject(raw.form_value),
    raw,
  };
}

export function resolveCardActionKey(event: CardCallbackEvent): string | null {
  const explicit = event.actionValue.action;
  if (typeof explicit === "string" && explicit.trim()) {
    return explicit.trim();
  }
  if (event.actionName.includes("__")) {
    const prefix = event.actionName.split("__", 1)[0]?.trim();
    if (prefix) return prefix;
  }
  if ("reply_text" in event.formValue) {
    return "draft:send";
  }
  return null;
}

export class CardActionRouter {
  private readonly handlers = new Map<string, CardActionHandler>();
  private readonly interceptors: CardActionInterceptor[] = [];
  private readonly storage: AssistantStorage;
  private readonly lark: LarkCliClient;
  private readonly logger: Logger;
  private selfOpenId: string | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stopped = false;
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
    this.logger = opts?.logger ?? createLogger("card-router");
  }

  registerAction(actionKey: string, handler: CardActionHandler): void {
    this.handlers.set(actionKey, handler);
  }

  registerInterceptor(interceptor: CardActionInterceptor): void {
    this.interceptors.push(interceptor);
  }

  async handleRawEvent(
    raw: Record<string, unknown>,
    overrideSelfOpenId?: string,
  ): Promise<CardActionResult> {
    const event = normalizeCardEvent(raw);
    const ownerId = overrideSelfOpenId ?? this.selfOpenId;

    // Guardrail 1: Only the authenticated owner may trigger card actions (strict fail-closed)
    if (!ownerId || !event.operatorId || event.operatorId !== ownerId) {
      this.logger.warn("Blocked unauthorized card callback", {
        operatorId: event.operatorId,
        expected: ownerId ?? "<unset>",
      });
      return { ok: false, ignored: true, reason: "unauthorized_operator" };
    }

    // Guardrail 2: Deduplicate repeated WebSocket delivery by event_id
    if (event.eventId && !this.storage.claimCallbackEvent(event.eventId)) {
      this.logger.debug("Ignored duplicate card callback", { eventId: event.eventId });
      return { ok: true, ignored: true, reason: "duplicate_event" };
    }

    // Guardrail 3: Route to registered interceptors (e.g. Dry-Run smoke cards) or domain handler
    const actionKey = resolveCardActionKey(event);
    if (!actionKey) {
      return { ok: true, ignored: true, reason: "unrecognized_action" };
    }

    let result: CardActionResult | null = null;
    try {
      for (const interceptor of this.interceptors) {
        const intercepted = await interceptor(actionKey, event);
        if (intercepted !== null) {
          result = intercepted;
          break;
        }
      }
      if (result === null) {
        const handler = this.handlers.get(actionKey);
        if (!handler) {
          this.logger.info("No handler registered for card action", { actionKey });
          return { ok: true, ignored: true, reason: "unhandled_action", action: actionKey };
        }
        result = await handler(event);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.error("Card action handler threw an error", {
        actionKey,
        eventId: event.eventId,
        error: errMsg,
      });
      await this.lark.notifyOwnerError({
        scope: `飞书卡片交互失败 (${actionKey})`,
        message: errMsg,
        detail: event.messageId ? `卡片消息 ID：${event.messageId}` : undefined,
        cooldownMs: 0,
      });
      throw err;
    }

    if (
      !result.ok &&
      (!result.ignored ||
        result.reason === "draft_not_found" ||
        result.reason === "proposal_not_found")
    ) {
      const friendlyReason =
        result.reason === "draft_not_found"
          ? "未找到对应草稿（可能已过期或被清理）"
          : result.reason === "proposal_not_found"
            ? "未找到对应风格提案（可能已过期或被清理）"
            : result.reason || "操作未成功完成";
      await this.lark.notifyOwnerError({
        scope: `飞书卡片操作未完成 (${actionKey})`,
        message: friendlyReason,
        detail: event.messageId ? `卡片消息 ID：${event.messageId}` : undefined,
        cooldownMs: 0,
      });
    }

    if (result.updatedCard && (event.token || event.messageId)) {
      let updatedOk = false;
      let lastUpdateErr = "";

      if (event.token) {
        try {
          await this.lark.updateInteractiveCard({
            token: event.token,
            card: result.updatedCard,
          });
          updatedOk = true;
        } catch (err) {
          lastUpdateErr = err instanceof Error ? err.message : String(err);
        }
      }

      if (!updatedOk && event.messageId && typeof this.lark.updateCardMessage === "function") {
        try {
          await this.lark.updateCardMessage({
            messageId: event.messageId,
            card: result.updatedCard,
          });
          updatedOk = true;
        } catch (fallbackErr) {
          lastUpdateErr = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        }
      }

      if (!updatedOk) {
        this.logger.warn("Card action succeeded but UI card update failed", {
          actionKey,
          error: lastUpdateErr,
        });
        await this.lark.notifyOwnerError({
          scope: `飞书卡片状态刷新失败 (${actionKey})`,
          message: lastUpdateErr || "unknown card update error",
          detail: "对应操作已执行完成，但刷新原卡片界面失败，请以实际发送/配置结果为准。",
          cooldownMs: 0,
        });
      }
    }

    return result;
  }

  isRunning(): boolean {
    return Boolean(this.child && !this.stopped);
  }

  async start(): Promise<void> {
    if (this.child && !this.stopped) return;
    this.stopped = false;
    if (!this.selfOpenId) {
      const identity = await this.lark.getSelfIdentity();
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
    this.logger.info("CardActionRouter stopped");
  }

  private spawnListener(): void {
    if (this.stopped) return;
    const proc = this.lark.spawnCardEventConsumer();
    this.child = proc;

    const stdoutLines = readline.createInterface({ input: proc.stdout });
    stdoutLines.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        this.logger.warn("Non-JSON line from card event consumer", { sample: trimmed.slice(0, 160) });
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      void this.handleRawEvent(parsed as Record<string, unknown>).catch((err) => {
        this.logger.error("Card callback handler crashed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });

    const stderrLines = readline.createInterface({ input: proc.stderr });
    stderrLines.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed.includes("[event] ready event_key=card.action.trigger")) {
        this.reconnectAttempt = 0;
        this.logger.info("Card callback listener READY");
      } else {
        this.logger.debug("lark-cli event stderr", { line: trimmed });
      }
    });

    proc.on("error", (err) => {
      this.logger.error("Card event consumer spawn error", { error: err.message });
      void this.lark.notifyOwnerError({
        scope: "飞书卡片回调监听启动异常",
        message: err.message,
        dedupeKey: "card-router-spawn-err",
        cooldownMs: 15 * 60 * 1000,
      });
    });

    proc.on("close", (code, signal) => {
      if (this.child === proc) {
        this.child = null;
      }
      if (this.stopped) return;
      this.reconnectAttempt += 1;
      const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempt, 5));
      this.logger.warn("Card event consumer exited unexpectedly; scheduling reconnect", {
        code,
        signal,
        delayMs,
      });
      if (this.reconnectAttempt === 3) {
        void this.lark.notifyOwnerError({
          scope: "飞书卡片回调长连接持续断开",
          message: `card.action.trigger 已连续重连 ${this.reconnectAttempt} 次（exit=${String(code)}, signal=${String(signal)}）`,
          detail: "重连期间点击飞书卡片按钮可能无响应，插件正在后台自动退避重连。",
          dedupeKey: "card-router-disconnect",
          cooldownMs: 30 * 60 * 1000,
        });
      }
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.spawnListener();
      }, delayMs);
      this.reconnectTimer.unref?.();
    });
  }
}
