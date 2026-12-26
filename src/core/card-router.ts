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

  async handleRawEvent(
    raw: Record<string, unknown>,
    overrideSelfOpenId?: string,
  ): Promise<CardActionResult> {
    const event = normalizeCardEvent(raw);
    const ownerId = overrideSelfOpenId ?? this.selfOpenId;

    // Guardrail 1: Only the authenticated owner may trigger card actions
    if (ownerId && event.operatorId && event.operatorId !== ownerId) {
      this.logger.warn("Blocked unauthorized card callback", {
        operatorId: event.operatorId,
        expected: ownerId,
      });
      return { ok: false, ignored: true, reason: "unauthorized_operator" };
    }

    // Guardrail 2: Deduplicate repeated WebSocket delivery by event_id
    if (event.eventId && !this.storage.claimCallbackEvent(event.eventId)) {
      this.logger.debug("Ignored duplicate card callback", { eventId: event.eventId });
      return { ok: true, ignored: true, reason: "duplicate_event" };
    }

    // Guardrail 3: Route to registered domain handler
    const actionKey = resolveCardActionKey(event);
    if (!actionKey) {
      return { ok: true, ignored: true, reason: "unrecognized_action" };
    }

    const handler = this.handlers.get(actionKey);
    if (!handler) {
      this.logger.info("No handler registered for card action", { actionKey });
      return { ok: true, ignored: true, reason: "unhandled_action", action: actionKey };
    }

    const result = await handler(event);

    if (result.updatedCard && event.token) {
      try {
        await this.lark.updateInteractiveCard({
          token: event.token,
          card: result.updatedCard,
        });
      } catch (err) {
        this.logger.warn("Card action succeeded but UI card update failed", {
          actionKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return result;
  }

  async start(): Promise<void> {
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
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.spawnListener();
      }, delayMs);
      this.reconnectTimer.unref?.();
    });
  }
}
