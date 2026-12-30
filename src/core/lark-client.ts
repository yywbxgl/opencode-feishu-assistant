import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LarkConfigSchema } from "../config/schema.js";
import type { z } from "zod";
import { createLogger, type Logger } from "./logger.js";

export type LarkConfig = z.infer<typeof LarkConfigSchema>;

export class LarkCliError extends Error {
  readonly transient: boolean;

  constructor(message: string, opts?: { transient?: boolean }) {
    super(message);
    this.name = "LarkCliError";
    this.transient = Boolean(opts?.transient);
  }
}

export interface SelfIdentity {
  openId: string;
  userName: string;
  botAvailable: boolean;
  appId: string;
}

export interface FeishuFlagItem {
  itemId: string;
  itemType: string;
  flagType: string;
  createTimeMs: number;
  updateTimeMs: number;
}

export interface FlagListResult {
  flagItems: FeishuFlagItem[];
  deleteFlagItems: FeishuFlagItem[];
  hasMore: boolean;
  pageToken: string | null;
}

export interface ChatBasicInfo {
  chatId: string;
  chatType: "p2p" | "group";
  name: string;
  external: boolean;
}

export interface LarkCommandRunnerResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type LarkCommandRunner = (
  exe: string,
  args: string[],
  opts: { stdinText?: string; timeoutMs: number },
) => Promise<LarkCommandRunnerResult>;

async function defaultCommandRunner(
  exe: string,
  args: string[],
  opts: { stdinText?: string; timeoutMs: number },
): Promise<LarkCommandRunnerResult> {
  return new Promise<LarkCommandRunnerResult>((resolve, reject) => {
    const child = spawn(exe, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText, "utf8");
    }
    child.stdin.end();
  });
}

function parseJsonDefensively(stdoutText: string): Record<string, unknown> | null {
  const trimmed = stdoutText.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const braceIdx = trimmed.indexOf("{");
    if (braceIdx > 0) {
      try {
        const parsed = JSON.parse(trimmed.slice(braceIdx));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Convert an ISO string, `YYYY-MM-DD HH:mm` local string, or epoch ms into strict
 * ISO 8601 without fractional seconds and with local timezone offset (e.g. `2026-12-26T13:55:00+08:00`),
 * which `lark-cli im +messages-search` and `+chat-messages-list` validate strictly.
 */
export function toLarkIso(input: string | number | Date): string {
  let date: Date;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(trimmed)) {
      return trimmed;
    }
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      date = new Date(n > 1e12 ? n : n * 1000);
    } else {
      date = new Date(trimmed);
    }
  } else if (typeof input === "number") {
    date = new Date(input > 1e12 ? input : input * 1000);
  } else {
    date = input;
  }
  if (Number.isNaN(date.getTime())) {
    return String(input);
  }
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMin);
  const offH = String(Math.floor(absOffset / 60)).padStart(2, "0");
  const offM = String(absOffset % 60).padStart(2, "0");
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${offH}:${offM}`
  );
}

export function resolveLarkCliPath(explicitPath?: string): string {
  const explicit = explicitPath?.trim();
  if (explicit) {
    if (fs.existsSync(explicit)) {
      return explicit;
    }
    if (!explicit.includes("/") && !explicit.includes("\\")) {
      const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
      for (const dir of pathDirs) {
        const full = path.join(dir, explicit);
        if (fs.existsSync(full)) {
          return full;
        }
      }
    }
    throw new LarkCliError(
      `Configured \`lark.cliPath\` could not be located: ${explicit}. Update \`lark.cliPath\` or unset it to auto-detect \`lark-cli\`.`,
    );
  }

  const candidates = [
    process.env.LARK_CLI_PATH,
    path.join(os.homedir(), ".local", "bin", "lark-cli"),
    "/usr/local/bin/lark-cli",
    "/usr/bin/lark-cli",
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  // Fall back to PATH lookup via executable name
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = path.join(dir, process.platform === "win32" ? "lark-cli.cmd" : "lark-cli");
    if (fs.existsSync(full)) {
      return full;
    }
  }

  throw new LarkCliError(
    "Could not locate `lark-cli`. Install lark-cli or set `lark.cliPath` / `LARK_CLI_PATH`.",
  );
}

export function resolveSessionResourceDir(sessionId?: string, rootDir?: string): string {
  const root = path.resolve(
    rootDir?.trim() || path.join(os.tmpdir(), "opencode", "feishu-resources"),
  );
  const safeSession =
    (sessionId ?? "")
      .trim()
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .replace(/^\.+/, "")
      .slice(0, 80) || "shared";
  return path.join(root, safeSession);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function formatLarkErrorDetail(errObj: Record<string, unknown>): { detail: string; code: string } {
  const code = errObj.code !== undefined && errObj.code !== null ? String(errObj.code).trim() : "";
  const type = String(errObj.type ?? "error");
  const message = String(errObj.message ?? JSON.stringify(errObj));
  const hint = errObj.hint ? ` (hint: ${String(errObj.hint)})` : "";
  return {
    code,
    detail: `${type}${code ? `(${code})` : ""}: ${message}${hint}`,
  };
}

function isRateLimitError(detail: string, errCode: string): boolean {
  return (
    errCode === "9499" ||
    errCode === "99991400" ||
    /too many request|rate[\s_-]*limit|HTTP\s*429/i.test(detail)
  );
}

const DEFAULT_LARK_TIMEOUT_MS = 45_000;

export class LarkCliClient {
  private readonly config: {
    cliPath?: string;
    defaultProfile: string;
    timeoutMs: number;
    retryTransientTimeouts: boolean;
  };
  private readonly runner: LarkCommandRunner;
  private readonly logger: Logger;
  private readonly rateLimitBackoffMs: number;
  private resolvedCliPath: string | null = null;
  private cachedIdentity: SelfIdentity | null = null;
  private readonly chatInfoCache = new Map<string, ChatBasicInfo>();
  private readonly errorAlertTimestamps = new Map<string, number>();

  constructor(
    config?: Partial<LarkConfig>,
    opts?: {
      runner?: LarkCommandRunner;
      logger?: Logger;
      rateLimitBackoffMs?: number;
      timeoutMs?: number;
      retryTransientTimeouts?: boolean;
    },
  ) {
    this.config = {
      cliPath: config?.cliPath,
      defaultProfile: config?.defaultProfile ?? "default",
      timeoutMs: opts?.timeoutMs ?? DEFAULT_LARK_TIMEOUT_MS,
      retryTransientTimeouts: opts?.retryTransientTimeouts ?? true,
    };
    this.runner = opts?.runner ?? defaultCommandRunner;
    this.logger = opts?.logger ?? createLogger("lark-client");
    this.rateLimitBackoffMs = opts?.rateLimitBackoffMs ?? 1500;
  }

  resolveCli(): string {
    if (!this.resolvedCliPath) {
      this.resolvedCliPath = resolveLarkCliPath(this.config.cliPath);
    }
    return this.resolvedCliPath;
  }

  async runJson(
    args: string[],
    opts?: { stdinText?: string; profile?: string; timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    const exe = this.resolveCli();
    const profile = opts?.profile ?? this.config.defaultProfile;
    const fullArgs =
      profile && profile !== "default" ? ["--profile", profile, ...args] : [...args];
    const timeoutMs = opts?.timeoutMs ?? this.config.timeoutMs;
    const retryEnabled = this.config.retryTransientTimeouts;
    const maxTimeoutAttempts = retryEnabled ? 2 : 1;
    const maxRateLimitAttempts = retryEnabled ? 3 : 1;

    let lastError: LarkCliError | null = null;
    for (let attempt = 1; attempt <= maxRateLimitAttempts; attempt += 1) {
      let result: LarkCommandRunnerResult;
      try {
        result = await this.runner(exe, fullArgs, {
          stdinText: opts?.stdinText,
          timeoutMs,
        });
      } catch (err) {
        throw new LarkCliError(
          `Failed to spawn lark-cli (${fullArgs.slice(0, 3).join(" ")}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (result.timedOut) {
        lastError = new LarkCliError(
          `lark-cli ${fullArgs.slice(0, 3).join(" ")} timed out after ${timeoutMs}ms`,
          { transient: true },
        );
        if (attempt < maxTimeoutAttempts) {
          this.logger.warn("Transient lark-cli timeout, retrying once", {
            cmd: fullArgs.slice(0, 3).join(" "),
          });
          continue;
        }
        throw lastError;
      }

      const payload = parseJsonDefensively(result.stdout);

      if (result.code !== 0) {
        const errPayload = payload ?? parseJsonDefensively(result.stderr);
        const errObj = errPayload?.error as Record<string, unknown> | undefined;
        const formatted = errObj ? formatLarkErrorDetail(errObj) : null;
        const detail =
          formatted?.detail ??
          (result.stderr.trim() || result.stdout.trim() || `exit code ${String(result.code)}`);
        const isTimeoutMsg = /timeout|ETIMEDOUT|ECONNRESET|deadline exceeded/i.test(detail);
        const isRateLimited = isRateLimitError(detail, formatted?.code ?? "");
        const isTransient = isTimeoutMsg || isRateLimited;
        lastError = new LarkCliError(`lark-cli failed: ${detail}`, { transient: isTransient });
        if (isRateLimited && attempt < maxRateLimitAttempts) {
          const delayMs = this.rateLimitBackoffMs * attempt;
          this.logger.warn("Transient lark-cli rate limit, backing off and retrying", {
            detail,
            attempt,
            delayMs,
          });
          if (delayMs > 0) await sleep(delayMs);
          continue;
        }
        if (isTimeoutMsg && attempt < maxTimeoutAttempts) {
          this.logger.warn("Transient lark-cli network error, retrying once", { detail });
          continue;
        }
        throw lastError;
      }

      if (!payload) {
        throw new LarkCliError(
          `Expected JSON from lark-cli ${fullArgs.slice(0, 3).join(" ")}, got: ${result.stdout.slice(0, 300)}`,
        );
      }

      if (payload.ok === false) {
        const errObj = payload.error as Record<string, unknown> | undefined;
        const formatted = errObj ? formatLarkErrorDetail(errObj) : null;
        const detail = formatted?.detail ?? String(errObj?.message ?? JSON.stringify(payload));
        const isRateLimited = isRateLimitError(detail, formatted?.code ?? "");
        lastError = new LarkCliError(`lark-cli API error: ${detail}`, { transient: isRateLimited });
        if (isRateLimited && attempt < maxRateLimitAttempts) {
          const delayMs = this.rateLimitBackoffMs * attempt;
          this.logger.warn("Transient lark-cli API rate limit, backing off and retrying", {
            detail,
            attempt,
            delayMs,
          });
          if (delayMs > 0) await sleep(delayMs);
          continue;
        }
        throw lastError;
      }

      return payload;
    }

    throw lastError ?? new LarkCliError("Unknown lark-cli error");
  }

  async getSelfIdentity(opts?: { refresh?: boolean; verify?: boolean }): Promise<SelfIdentity> {
    if (this.cachedIdentity && !opts?.refresh) {
      return this.cachedIdentity;
    }
    const args = opts?.verify ? ["auth", "status", "--verify", "--json"] : ["auth", "status"];
    const payload = await this.runJson(args);
    const identities = (payload.identities ?? {}) as Record<string, Record<string, unknown>>;
    const userInfo = identities.user ?? {};
    const botInfo = identities.bot ?? {};
    const openId = userInfo.openId ? String(userInfo.openId) : "";

    if (!userInfo.available || !openId) {
      throw new LarkCliError("User identity is not logged in on lark-cli. Run `lark-cli auth login`.");
    }

    this.cachedIdentity = {
      openId,
      userName: String(userInfo.userName ?? "Me"),
      botAvailable: Boolean(botInfo.available),
      appId: String(payload.appId ?? ""),
    };
    return this.cachedIdentity;
  }

  // -------------------------------------------------------------------------
  // IM Read Operations (--as user)
  // -------------------------------------------------------------------------

  async searchMessages(params: {
    chatType?: "p2p" | "group";
    isAtMe?: boolean;
    senderId?: string;
    query?: string;
    startIso?: string;
    endIso?: string;
    excludeBots?: boolean;
    pageSize?: number;
    pageAll?: boolean;
    pageLimit?: number;
  }): Promise<Record<string, unknown>[]> {
    const args = [
      "im",
      "+messages-search",
      "--as",
      "user",
      "--page-size",
      String(params.pageSize ?? 30),
      "--no-reactions",
      "--format",
      "json",
    ];
    if (params.chatType) args.push("--chat-type", params.chatType);
    if (params.isAtMe) args.push("--is-at-me");
    if (params.senderId) args.push("--sender", params.senderId);
    if (params.query !== undefined) args.push("--query", params.query);
    if (params.startIso) args.push("--start", toLarkIso(params.startIso));
    if (params.endIso) args.push("--end", toLarkIso(params.endIso));
    if (params.excludeBots) args.push("--exclude-sender-type", "bot");
    if (params.pageAll) {
      args.push("--page-all");
      if (params.pageLimit) args.push("--page-limit", String(params.pageLimit));
    }

    const payload = await this.runJson(args);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const list = data.messages ?? data.items ?? [];
    return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
  }

  async listChatMessages(params: {
    chatId: string;
    startIso?: string;
    endIso?: string;
    order?: "asc" | "desc";
    pageSize?: number;
    pageAll?: boolean;
    pageLimit?: number;
  }): Promise<Record<string, unknown>[]> {
    const args = [
      "im",
      "+chat-messages-list",
      "--as",
      "user",
      "--chat-id",
      params.chatId,
      "--page-size",
      String(params.pageSize ?? 50),
      "--order",
      params.order ?? "desc",
      "--no-reactions",
      "--format",
      "json",
    ];
    if (params.startIso) args.push("--start", toLarkIso(params.startIso));
    if (params.endIso) args.push("--end", toLarkIso(params.endIso));
    if (params.pageAll) {
      args.push("--page-all");
      if (params.pageLimit) args.push("--page-limit", String(params.pageLimit));
    }
    const payload = await this.runJson(args);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const list = data.messages ?? data.items ?? [];
    return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
  }

  async listThreadMessages(params: {
    threadId: string;
    pageSize?: number;
  }): Promise<Record<string, unknown>[]> {
    const payload = await this.runJson([
      "im",
      "+threads-messages-list",
      "--as",
      "user",
      "--thread",
      params.threadId,
      "--page-size",
      String(params.pageSize ?? 20),
      "--order",
      "asc",
      "--no-reactions",
      "--format",
      "json",
    ]);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const list = data.messages ?? data.items ?? [];
    return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
  }

  async getMessagesReadStatus(messageIds: string[]): Promise<Record<string, boolean>> {
    const result: Record<string, boolean> = {};
    const unique = Array.from(new Set(messageIds.filter(Boolean)));
    for (let i = 0; i < unique.length; i += 50) {
      const batch = unique.slice(i, i + 50);
      const payload = await this.runJson([
        "im",
        "+messages-read-status",
        "--message-ids",
        batch.join(","),
        "--as",
        "user",
        "--format",
        "json",
      ]);
      const data = (payload.data ?? payload) as Record<string, unknown>;
      const items = Array.isArray(data.items) ? (data.items as Record<string, unknown>[]) : [];
      for (const item of items) {
        const mid = item.message_id ? String(item.message_id) : "";
        if (mid) result[mid] = Boolean(item.is_read);
      }
    }
    return result;
  }

  async mgetMessages(
    messageIds: string[],
    asIdentity: "user" | "bot" = "user",
  ): Promise<Record<string, unknown>[]> {
    if (messageIds.length === 0) return [];
    const payload = await this.runJson([
      "im",
      "+messages-mget",
      "--as",
      asIdentity,
      "--message-ids",
      messageIds.join(","),
      "--no-reactions",
      "--format",
      "json",
    ]);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const list = data.messages ?? data.items ?? [];
    return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
  }

  /**
   * Download an image or file attachment from a Feishu message into a per-session
   * temporary directory (`<tmpdir>/opencode/feishu-resources/<sessionId>/`) using argv execution.
   */
  async downloadMessageResource(params: {
    messageId: string;
    fileKey: string;
    type: "file" | "image";
    filename?: string;
    sessionId?: string;
    outputDir?: string;
    asIdentity?: "user" | "bot";
  }): Promise<{
    savedPath: string;
    workspaceDir: string;
    sizeBytes: number;
    messageId: string;
    fileKey: string;
    type: "file" | "image";
  }> {
    const messageId = params.messageId.trim();
    const fileKey = params.fileKey.trim();
    if (!messageId || !fileKey) {
      throw new LarkCliError("messageId and fileKey are required to download a message resource");
    }

    const baseDir = path.resolve(
      params.outputDir?.trim() || resolveSessionResourceDir(params.sessionId),
    );
    fs.mkdirSync(baseDir, { recursive: true });

    const safePrefix = `${messageId}_${fileKey}`.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
    const safeName = params.filename
      ? path
          .basename(params.filename.trim())
          .replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "_")
          .replace(/^\.+/, "")
          .slice(0, 100)
      : "";
    const targetPath = path.join(baseDir, safeName ? `${safePrefix}_${safeName}` : safePrefix);

    const payload = await this.runJson([
      "im",
      "+messages-resources-download",
      "--as",
      params.asIdentity ?? "user",
      "--message-id",
      messageId,
      "--file-key",
      fileKey,
      "--type",
      params.type,
      "--output",
      targetPath,
      "--format",
      "json",
    ]);

    const data = (payload.data ?? payload) as Record<string, unknown>;
    const savedPath = String(data.saved_path ?? data.output ?? targetPath);
    let sizeBytes = Number(data.size_bytes ?? 0);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
      try {
        sizeBytes = fs.statSync(savedPath).size;
      } catch {
        sizeBytes = 0;
      }
    }

    return {
      savedPath,
      workspaceDir: baseDir,
      sizeBytes,
      messageId,
      fileKey,
      type: params.type,
    };
  }

  async listChats(params?: { query?: string; pageSize?: number }): Promise<Record<string, unknown>[]> {
    const cmd = params?.query ? "+chat-search" : "+chat-list";
    const args = [
      "im",
      cmd,
      "--as",
      "user",
      "--page-size",
      String(params?.pageSize ?? 50),
      "--format",
      "json",
    ];
    if (params?.query) args.push("--query", params.query);
    const payload = await this.runJson(args);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const list = data.chats ?? data.items ?? [];
    return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
  }

  async listFeedGroups(): Promise<Array<{ groupId: string; name: string; type: string }>> {
    const payload = await this.runJson([
      "im",
      "+feed-group-list",
      "--as",
      "user",
      "--page-all",
      "--format",
      "json",
    ]);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const groups = Array.isArray(data.groups) ? (data.groups as Record<string, unknown>[]) : [];
    return groups
      .map((g) => ({
        groupId: String(g.group_id ?? ""),
        name: String(g.name ?? ""),
        type: String(g.type ?? "normal"),
      }))
      .filter((g) => Boolean(g.groupId && g.name));
  }

  async listFeedGroupItems(
    feedGroupId: string,
  ): Promise<Array<{ chatId: string; chatName: string; feedType: string; updateTimeMs: number }>> {
    const payload = await this.runJson([
      "im",
      "+feed-group-list-item",
      "--as",
      "user",
      "--feed-group-id",
      feedGroupId,
      "--page-all",
      "--format",
      "json",
    ]);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const items = Array.isArray(data.items) ? (data.items as Record<string, unknown>[]) : [];
    return items
      .map((item) => ({
        chatId: String(item.feed_id ?? ""),
        chatName: String(item.chat_name ?? ""),
        feedType: String(item.feed_type ?? ""),
        updateTimeMs: Number(item.update_time ?? 0) || 0,
      }))
      .filter((item) => item.feedType === "chat" && item.chatId.startsWith("oc_"));
  }

  async listFeedShortcuts(): Promise<Array<{ chatId: string; chatName: string }>> {
    const payload = await this.runJson([
      "im",
      "+feed-shortcut-list",
      "--as",
      "user",
      "--format",
      "json",
    ]);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const items = Array.isArray(data.shortcuts ?? data.items)
      ? ((data.shortcuts ?? data.items) as Record<string, unknown>[])
      : [];
    return items
      .map((item) => {
        const detail = (item.detail && typeof item.detail === "object"
          ? item.detail
          : {}) as Record<string, unknown>;
        const chatMode = String(detail.chat_mode ?? "");
        const chatId = String(item.feed_card_id ?? item.feed_id ?? item.chat_id ?? detail.chat_id ?? "");
        const chatName = String(detail.name ?? item.chat_name ?? "");
        return { chatId, chatName, chatMode };
      })
      .filter(
        (item) =>
          item.chatId.startsWith("oc_") &&
          (item.chatMode === "" || item.chatMode === "group" || item.chatMode === "topic"),
      )
      .map(({ chatId, chatName }) => ({ chatId, chatName }));
  }

  async getChatInfo(chatId: string): Promise<ChatBasicInfo | null> {
    const cleanId = chatId.trim();
    if (!cleanId) return null;
    const cached = this.chatInfoCache.get(cleanId);
    if (cached !== undefined) return cached;
    try {
      const payload = await this.runJson([
        "im",
        "chats",
        "get",
        "--as",
        "user",
        "--chat-id",
        cleanId,
        "--format",
        "json",
      ]);
      const data = (payload.data ?? payload) as Record<string, unknown>;
      const chatMode = String(data.chat_mode ?? "").trim().toLowerCase();
      const info: ChatBasicInfo = {
        chatId: cleanId,
        chatType: chatMode === "p2p" ? "p2p" : "group",
        name: String(data.name ?? "").trim(),
        external: Boolean(data.external),
      };
      this.chatInfoCache.set(cleanId, info);
      return info;
    } catch {
      return null;
    }
  }

  async isExternalChat(chatId: string): Promise<boolean> {
    const info = await this.getChatInfo(chatId);
    return info ? info.external : false;
  }

  async listFlags(opts?: {
    pageToken?: string;
    pageSize?: number;
    pageAll?: boolean;
    pageLimit?: number;
  }): Promise<FlagListResult> {
    const args = [
      "im",
      "+flag-list",
      "--as",
      "user",
      "--page-size",
      String(opts?.pageSize ?? 50),
      "--enrich-feed-thread=false",
      "--format",
      "json",
    ];
    if (opts?.pageToken) args.push("--page-token", opts.pageToken);
    if (opts?.pageAll) {
      args.push("--page-all");
      if (opts.pageLimit) args.push("--page-limit", String(opts.pageLimit));
    }
    const payload = await this.runJson(args);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const normalizeList = (raw: unknown): FeishuFlagItem[] => {
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
        .map((entry) => ({
          itemId: String(entry.item_id ?? "").trim(),
          itemType: String(entry.item_type ?? "").trim(),
          flagType: String(entry.flag_type ?? "").trim(),
          createTimeMs: Number(entry.create_time ?? 0) || 0,
          updateTimeMs: Number(entry.update_time ?? 0) || 0,
        }))
        .filter((entry) => Boolean(entry.itemId));
    };
    const tokenRaw = typeof data.page_token === "string" ? data.page_token.trim() : "";
    return {
      flagItems: normalizeList(data.flag_items),
      deleteFlagItems: normalizeList(data.delete_flag_items),
      hasMore: Boolean(data.has_more),
      pageToken: tokenRaw || null,
    };
  }

  async cancelFlag(messageId: string): Promise<void> {
    const cleanId = messageId.trim();
    if (!cleanId) return;
    await this.runJson([
      "im",
      "+flag-cancel",
      "--as",
      "user",
      "--message-id",
      cleanId,
      "--format",
      "json",
    ]);
  }

  // -------------------------------------------------------------------------
  // IM Write Operations (Bot notifications + User reply restricted to CardRouter)
  // -------------------------------------------------------------------------

  async sendTextAsBot(params: {
    userId: string;
    text: string;
    idempotencyKey?: string;
  }): Promise<Record<string, unknown>> {
    const args = [
      "im",
      "+messages-send",
      "--as",
      "bot",
      "--user-id",
      params.userId,
      "--text",
      "-",
      "--format",
      "json",
    ];
    if (params.idempotencyKey) {
      args.push("--idempotency-key", params.idempotencyKey.slice(0, 50));
    }
    const payload = await this.runJson(args, { stdinText: params.text });
    return ((payload.data ?? payload) as Record<string, unknown>);
  }

  /**
   * Best-effort plain-text error alert pushed to the owner's Feishu bot DM.
   * Uses plain `--text` (no Card 2.0 schema) so alerts still get through even when
   * interactive card sending or card callbacks fail. Never throws.
   */
  async notifyOwnerError(params: {
    scope: string;
    message: string;
    detail?: string;
    dedupeKey?: string;
    cooldownMs?: number;
  }): Promise<boolean> {
    const cooldownMs = params.cooldownMs ?? 15 * 60 * 1000;
    const key = params.dedupeKey ?? `${params.scope}:${params.message.slice(0, 80)}`;
    const now = Date.now();
    if (cooldownMs > 0) {
      const last = this.errorAlertTimestamps.get(key);
      if (last !== undefined && now - last < cooldownMs) {
        return false;
      }
    }

    try {
      const identity = await this.getSelfIdentity();
      if (!identity.botAvailable || !identity.openId) {
        return false;
      }
      const cleanMessage = params.message.replace(/\s+/g, " ").trim().slice(0, 300);
      const lines = [
        `⚠️ [飞书助理异常] ${params.scope}`,
        `原因：${cleanMessage || "未知错误"}`,
      ];
      if (params.detail && params.detail.trim()) {
        lines.push(`详情：${params.detail.replace(/\s+/g, " ").trim().slice(0, 400)}`);
      }
      lines.push("提示：可在 OpenCode 运行 /feishu-status 查看运行状态。");

      await this.sendTextAsBot({
        userId: identity.openId,
        text: lines.join("\n"),
      });
      if (cooldownMs > 0) {
        this.errorAlertTimestamps.set(key, now);
      }
      return true;
    } catch (alertErr) {
      this.logger.warn("Failed to deliver owner error alert via bot", {
        scope: params.scope,
        error: alertErr instanceof Error ? alertErr.message : String(alertErr),
      });
      return false;
    }
  }

  async sendCardAsBot(params: {
    userId: string;
    card: Record<string, unknown>;
    idempotencyKey?: string;
    notifyOnError?: boolean;
  }): Promise<Record<string, unknown>> {
    const args = [
      "im",
      "+messages-send",
      "--as",
      "bot",
      "--user-id",
      params.userId,
      "--msg-type",
      "interactive",
      "--content",
      "-",
      "--format",
      "json",
    ];
    if (params.idempotencyKey) {
      args.push("--idempotency-key", params.idempotencyKey.slice(0, 50));
    }
    try {
      const payload = await this.runJson(args, { stdinText: JSON.stringify(params.card) });
      return ((payload.data ?? payload) as Record<string, unknown>);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (params.notifyOnError !== false) {
        const headerTitle =
          (params.card.header as { title?: { content?: unknown } } | undefined)?.title?.content;
        await this.notifyOwnerError({
          scope: "飞书卡片发送失败",
          message: errMsg,
          detail: headerTitle ? `卡片标题：${String(headerTitle)}` : undefined,
          dedupeKey: `send-card-err:${String(headerTitle ?? "")}:${errMsg.slice(0, 60)}`,
          cooldownMs: 5 * 60 * 1000,
        });
      }
      throw err;
    }
  }

  async updateInteractiveCard(params: {
    token: string;
    card: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    const payload = await this.runJson([
      "api",
      "POST",
      "/open-apis/interactive/v1/card/update",
      "--as",
      "bot",
      "--data",
      JSON.stringify({ token: params.token, card: params.card }),
    ]);
    return ((payload.data ?? payload) as Record<string, unknown>);
  }

  /**
   * Update a previously sent bot interactive card message in-place by `message_id`
   * (e.g. silently marking an outdated pending draft card as resolved without pushing new messages).
   */
  async updateCardMessage(params: {
    messageId: string;
    card: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    const payload = await this.runJson([
      "api",
      "PATCH",
      `/open-apis/im/v1/messages/${encodeURIComponent(params.messageId)}`,
      "--as",
      "bot",
      "--data",
      JSON.stringify({ content: JSON.stringify(params.card) }),
    ]);
    return ((payload.data ?? payload) as Record<string, unknown>);
  }

  /**
   * Reply using the user's OWN personal account (`--as user`).
   * Physical isolation invariant: MUST ONLY be invoked by CardActionRouter after user clicks Approve.
   */
  async replyAsUser(params: {
    messageId: string;
    text: string;
    replyInThread?: boolean;
    idempotencyKey?: string;
  }): Promise<Record<string, unknown>> {
    const args = [
      "im",
      "+messages-reply",
      "--as",
      "user",
      "--message-id",
      params.messageId,
      "--text",
      params.text,
      "--format",
      "json",
    ];
    if (params.replyInThread) args.push("--reply-in-thread");
    if (params.idempotencyKey) args.push("--idempotency-key", params.idempotencyKey.slice(0, 50));
    const payload = await this.runJson(args);
    return ((payload.data ?? payload) as Record<string, unknown>);
  }

  // -------------------------------------------------------------------------
  // VC (Meetings) Read Operations for Personal Daily Recap
  // -------------------------------------------------------------------------

  async searchMeetings(params: { startIso: string; endIso: string }): Promise<Record<string, unknown>[]> {
    const payload = await this.runJson([
      "vc",
      "+search",
      "--start",
      toLarkIso(params.startIso),
      "--end",
      toLarkIso(params.endIso),
      "--format",
      "json",
      "--as",
      "user",
    ]);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const list = data.meetings ?? data.items ?? [];
    return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
  }

  async getMeeting(meetingId: string): Promise<Record<string, unknown>> {
    const payload = await this.runJson([
      "vc",
      "meeting",
      "get",
      "--meeting-id",
      meetingId,
      "--with-participants",
      "--as",
      "user",
      "--format",
      "json",
    ]);
    return ((payload.data ?? payload) as Record<string, unknown>);
  }

  async getMeetingDetail(meetingId: string): Promise<Record<string, unknown>> {
    const payload = await this.runJson([
      "vc",
      "+detail",
      "--meeting-ids",
      meetingId,
      "--as",
      "user",
      "--format",
      "json",
    ]);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const items = data.meetings ?? data.items;
    if (Array.isArray(items) && items.length > 0 && typeof items[0] === "object" && items[0]) {
      return items[0] as Record<string, unknown>;
    }
    return data;
  }

  async getNoteDetail(noteId: string): Promise<Record<string, unknown>> {
    const payload = await this.runJson([
      "note",
      "+detail",
      "--note-id",
      noteId,
      "--as",
      "user",
      "--format",
      "json",
    ]);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    if (data.note && typeof data.note === "object") {
      return data.note as Record<string, unknown>;
    }
    return data;
  }

  async getMinuteSummary(minuteToken: string): Promise<string | null> {
    const payload = await this.runJson([
      "minutes",
      "+detail",
      "--minute-tokens",
      minuteToken,
      "--summary",
      "--as",
      "user",
      "--format",
      "json",
    ]);
    const data = (payload.data ?? payload) as Record<string, unknown>;
    const list = Array.isArray(data.minutes) ? (data.minutes as Record<string, unknown>[]) : [];
    const first = list[0];
    if (!first || first.error) return null;
    const summary = first.summary ?? first.ai_summary;
    return typeof summary === "string" && summary.trim() ? summary.trim() : null;
  }

  // -------------------------------------------------------------------------
  // Docs Read Operations (meeting notes)
  // -------------------------------------------------------------------------

  async fetchDoc(params: {
    docRef: string;
    detail?: "simple" | "with-ids" | "full";
    docFormat?: "xml" | "markdown" | "im-markdown";
    scope?: "full" | "outline" | "range" | "keyword" | "section";
    startBlockId?: string;
    profile?: string;
  }): Promise<Record<string, unknown>> {
    const args = ["docs", "+fetch", "--doc", params.docRef, "--as", "user"];
    if (params.detail) args.push("--detail", params.detail);
    if (params.docFormat) args.push("--doc-format", params.docFormat);
    if (params.scope) args.push("--scope", params.scope);
    if (params.startBlockId) args.push("--start-block-id", params.startBlockId);
    return this.runJson(args, { profile: params.profile });
  }

  // -------------------------------------------------------------------------
  // Event Consumer Process (`card.action.trigger`)
  // -------------------------------------------------------------------------

  private buildProfileArgs(args: string[], profile?: string): string[] {
    const resolved = profile ?? this.config.defaultProfile;
    return resolved && resolved !== "default" ? ["--profile", resolved, ...args] : [...args];
  }

  spawnCardEventConsumer(): ChildProcessWithoutNullStreams {
    const exe = this.resolveCli();
    return spawn(exe, this.buildProfileArgs(["event", "consume", "card.action.trigger", "--as", "bot"]), {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  }

  spawnBotMessageEventConsumer(): ChildProcessWithoutNullStreams {
    const exe = this.resolveCli();
    return spawn(exe, this.buildProfileArgs(["event", "consume", "im.message.receive_v1", "--as", "bot"]), {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  }
}
