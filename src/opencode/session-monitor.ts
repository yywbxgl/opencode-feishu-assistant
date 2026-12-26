import type { Plugin } from "@opencode/plugin";
import type { LarkCliClient } from "../core/lark-client.js";
import { createLogger, type Logger } from "../core/logger.js";

export type MonitoredEventType =
  | "session.execution.failed"
  | "session.execution.interrupted"
  | "session.execution.succeeded"
  | "session.retry.scheduled"
  | "permission.asked";

export const MONITORED_SESSION_EVENTS: readonly MonitoredEventType[] = [
  "session.execution.failed",
  "session.execution.interrupted",
  "session.execution.succeeded",
  "session.retry.scheduled",
  "permission.asked",
] as const;

export interface MonitoredSessionEvent {
  readonly type: string;
  readonly data?: Record<string, unknown>;
}

interface TrackedSession {
  sessionId: string;
  agent: string;
  label: string;
  title: string;
  startedAt: number;
  retryAlerted: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const AGENT_LABELS: Record<string, string> = {
  "feishu-triage": "收件箱回复草拟",
  "feishu-digest": "每日晚报生成",
  "feishu-style": "回复风格自进化",
};

const DEFAULT_WATCHDOG_MS = 15 * 60 * 1000;

const AGENT_WATCHDOG_MS: Record<string, number> = {
  "feishu-triage": 15 * 60 * 1000,
  "feishu-digest": 15 * 60 * 1000,
  "feishu-style": 15 * 60 * 1000,
};

function formatAgentLabel(agent: string): string {
  return AGENT_LABELS[agent] ?? `后台助理任务 (${agent})`;
}

function formatErrorObject(raw: unknown): string {
  if (!raw || typeof raw !== "object") return String(raw ?? "未知错误");
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === "string" && obj.type.trim() ? obj.type.trim() : "";
  const message = typeof obj.message === "string" && obj.message.trim() ? obj.message.trim() : "";
  const status = typeof obj.status === "number" ? `HTTP ${obj.status}` : "";
  const parts = [type, status, message].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "未知错误";
}

/**
 * Tracks background OpenCode sessions spawned by this plugin (`feishu-triage`,
 * `feishu-digest`, `feishu-style`) and pushes immediate Feishu bot alerts when
 * a session fails, stalls on permissions, retries repeatedly, gets unexpectedly
 * interrupted, or exceeds its execution watchdog timeout.
 */
export class BackgroundSessionMonitor {
  private readonly lark: LarkCliClient;
  private readonly logger: Logger;
  private readonly tracked = new Map<string, TrackedSession>();
  private readonly watchdogOverrides: Record<string, number>;
  private abortController: AbortController | null = null;

  constructor(
    lark: LarkCliClient,
    opts?: { logger?: Logger; watchdogMs?: Record<string, number> },
  ) {
    this.lark = lark;
    this.logger = opts?.logger ?? createLogger("session-monitor");
    this.watchdogOverrides = opts?.watchdogMs ?? {};
  }

  getTrackedCount(): number {
    return this.tracked.size;
  }

  trackSession(params: { sessionId: string; agent: string; title: string }): void {
    this.clearSession(params.sessionId);

    const label = formatAgentLabel(params.agent);
    const timeoutMs =
      this.watchdogOverrides[params.agent] ??
      AGENT_WATCHDOG_MS[params.agent] ??
      DEFAULT_WATCHDOG_MS;

    const entry: TrackedSession = {
      sessionId: params.sessionId,
      agent: params.agent,
      label,
      title: params.title,
      startedAt: Date.now(),
      retryAlerted: false,
      timer: null,
    };

    if (timeoutMs > 0) {
      const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
      entry.timer = setTimeout(() => {
        if (!this.tracked.has(params.sessionId)) return;
        this.logger.warn("Background session exceeded watchdog timeout", {
          sessionId: params.sessionId,
          agent: params.agent,
          title: params.title,
          timeoutMs,
        });
        void this.lark.notifyOwnerError({
          scope: `${label}执行超时未完成`,
          message: `任务已运行超过 ${minutes} 分钟仍未结束`,
          detail: `任务「${params.title}」（会话 ${params.sessionId}）可能卡在模型响应或外部工具调用，可在 OpenCode 中查看进度。`,
          dedupeKey: `session-timeout:${params.sessionId}`,
          cooldownMs: 30 * 60 * 1000,
        });
      }, timeoutMs);
      entry.timer.unref?.();
    }

    this.tracked.set(params.sessionId, entry);
  }

  async reportLaunchFailure(params: {
    agent: string;
    title: string;
    error: unknown;
  }): Promise<void> {
    const label = formatAgentLabel(params.agent);
    const errMsg = params.error instanceof Error ? params.error.message : String(params.error);
    this.logger.error("Failed to launch background OpenCode session", {
      agent: params.agent,
      title: params.title,
      error: errMsg,
    });
    await this.lark.notifyOwnerError({
      scope: `${label}启动失败`,
      message: errMsg,
      detail: `任务「${params.title}」未能创建或启动后台会话，请检查 OpenCode 模型配置与服务状态。`,
      cooldownMs: 0,
    });
  }

  async handleEvent(event: MonitoredSessionEvent): Promise<void> {
    const data = event.data ?? {};
    const sessionId = typeof data.sessionID === "string" ? data.sessionID : "";
    if (!sessionId) return;

    const entry = this.tracked.get(sessionId);
    if (!entry) return;

    if (event.type === "session.execution.succeeded") {
      this.clearSession(sessionId);
      return;
    }

    if (event.type === "session.execution.failed") {
      this.clearSession(sessionId);
      const errText = formatErrorObject(data.error);
      this.logger.error("Background OpenCode session execution failed", {
        sessionId,
        agent: entry.agent,
        title: entry.title,
        error: errText,
      });
      await this.lark.notifyOwnerError({
        scope: `${entry.label}执行失败`,
        message: errText,
        detail: `任务「${entry.title}」（会话 ${sessionId}）执行出错，未能产出结果。`,
        cooldownMs: 0,
      });
      return;
    }

    if (event.type === "session.execution.interrupted") {
      this.clearSession(sessionId);
      const reason = typeof data.reason === "string" ? data.reason : "unknown";
      if (reason === "user") return;
      this.logger.warn("Background OpenCode session interrupted unexpectedly", {
        sessionId,
        agent: entry.agent,
        title: entry.title,
        reason,
      });
      await this.lark.notifyOwnerError({
        scope: `${entry.label}被意外中断`,
        message: `中断原因：${reason}`,
        detail: `任务「${entry.title}」（会话 ${sessionId}）未正常完成。`,
        cooldownMs: 0,
      });
      return;
    }

    if (event.type === "session.retry.scheduled") {
      const attempt = typeof data.attempt === "number" ? data.attempt : 1;
      if (attempt >= 2 && !entry.retryAlerted) {
        entry.retryAlerted = true;
        const errText = formatErrorObject(data.error);
        this.logger.warn("Background OpenCode session retrying after model error", {
          sessionId,
          agent: entry.agent,
          attempt,
          error: errText,
        });
        await this.lark.notifyOwnerError({
          scope: `${entry.label}模型调用重试中`,
          message: `第 ${attempt} 次重试（${errText}）`,
          detail: `任务「${entry.title}」（会话 ${sessionId}）仍在等待模型恢复，若最终失败会再次通知。`,
          dedupeKey: `session-retry:${sessionId}`,
          cooldownMs: 10 * 60 * 1000,
        });
      }
      return;
    }

    if (event.type === "permission.asked") {
      const action = typeof data.action === "string" ? data.action : "unknown";
      const resources = Array.isArray(data.resources)
        ? data.resources.slice(0, 3).map(String).join(", ")
        : "";
      this.logger.warn("Background OpenCode session paused waiting for permission", {
        sessionId,
        agent: entry.agent,
        action,
        resources,
      });
      await this.lark.notifyOwnerError({
        scope: `${entry.label}等待权限确认`,
        message: `需要在 OpenCode 中确认权限（${action}${resources ? `: ${resources}` : ""}）`,
        detail: `任务「${entry.title}」（会话 ${sessionId}）当前已暂停，确认后会自动继续执行。`,
        dedupeKey: `session-perm:${sessionId}:${action}`,
        cooldownMs: 60 * 1000,
      });
    }
  }

  attachOpenCodeEvents(ctx: Plugin.Context): void {
    if (this.abortController) return;
    if (!ctx.event || typeof ctx.event.subscribe !== "function") return;

    const controller = new AbortController();
    this.abortController = controller;

    void (async () => {
      try {
        const stream = ctx.event.subscribe({
          types: [...MONITORED_SESSION_EVENTS],
          signal: controller.signal,
        });
        for await (const ev of stream) {
          if (controller.signal.aborted) break;
          await this.handleEvent(ev as unknown as MonitoredSessionEvent);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          this.logger.warn("OpenCode event subscription ended unexpectedly", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (this.abortController === controller) {
          this.abortController = null;
        }
      }
    })();
  }

  stop(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    for (const sessionId of Array.from(this.tracked.keys())) {
      this.clearSession(sessionId);
    }
  }

  private clearSession(sessionId: string): void {
    const existing = this.tracked.get(sessionId);
    if (!existing) return;
    if (existing.timer) {
      clearTimeout(existing.timer);
      existing.timer = null;
    }
    this.tracked.delete(sessionId);
  }
}
