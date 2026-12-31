import crypto from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import type { AssistantConfig } from "../config/schema.js";
import { ConfigStore } from "../config/store.js";
import { ArchiveService } from "../modules/archive/service.js";
import { BotChatService } from "../modules/bot-chat/service.js";
import { DailyDigestService } from "../modules/daily-digest/service.js";
import { InboxService } from "../modules/inbox/service.js";
import { formatSmokeReportText, SmokeTestService } from "../modules/smoke/service.js";
import { StyleReviewService } from "../modules/style-review/service.js";
import { BackgroundSessionMonitor } from "../opencode/session-monitor.js";
import { BotMessageRouter } from "./bot-router.js";
import { CardActionRouter } from "./card-router.js";
import {
  wrapLegacyLauncher,
  type CognitiveRuntime,
  type SessionLauncher,
} from "./cognition.js";
import { LarkCliClient } from "./lark-client.js";
import { createLogger, type Logger } from "./logger.js";
import { MemoryFiles } from "./memory-files.js";
import { AssistantScheduler } from "./scheduler.js";
import { AssistantStorage } from "./storage.js";

const WEEKDAY_LABELS: Record<string, string> = {
  "0": "周日",
  "1": "周一",
  "2": "周二",
  "3": "周三",
  "4": "周四",
  "5": "周五",
  "6": "周六",
  "7": "周日",
};

export function formatIntervalHint(seconds: number): string {
  if (seconds >= 3600 && seconds % 3600 === 0) return `每 ${seconds / 3600} 小时`;
  if (seconds >= 60 && seconds % 60 === 0) return `每 ${seconds / 60} 分钟`;
  return `每 ${seconds} 秒`;
}

export function formatCronHint(cron: string): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return cron.trim();
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];

  const stepMin = min.match(/^\*\/(\d+)$/);
  if (stepMin && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return `每 ${stepMin[1]} 分钟`;
  }
  const stepHour = hour.match(/^\*\/(\d+)$/);
  if (min === "0" && stepHour && dom === "*" && mon === "*" && dow === "*") {
    return `每 ${stepHour[1]} 小时`;
  }
  if (/^\d{1,2}$/.test(min) && /^\d{1,2}$/.test(hour) && dom === "*" && mon === "*") {
    const time = `${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;
    if (dow === "*") return `每天 ${time}`;
    if (dow === "1-5") return `工作日 ${time}`;
    if (WEEKDAY_LABELS[dow]) return `每${WEEKDAY_LABELS[dow]} ${time}`;
  }
  return cron.trim();
}

const LEASE_KEY = "feishu-assistant-leader";
const LEASE_TTL_MS = 30_000;
const LEASE_RENEW_MS = 10_000;

export interface AssistantRuntime {
  readonly ownerId: string;
  readonly configStore: ConfigStore;
  readonly memoryFiles: MemoryFiles;
  readonly storage: AssistantStorage;
  readonly lark: LarkCliClient;
  readonly scheduler: AssistantScheduler;
  readonly cardRouter: CardActionRouter;
  readonly botRouter: BotMessageRouter;
  readonly archive: ArchiveService;
  readonly inbox: InboxService;
  readonly dailyDigest: DailyDigestService;
  readonly styleReview: StyleReviewService;
  readonly botChat: BotChatService;
  readonly smoke: SmokeTestService;
  readonly sessionMonitor: BackgroundSessionMonitor;
  readonly logger: Logger;
  isLeader(): boolean;
  getConfig(): AssistantConfig;
  getCognitiveRuntime(): CognitiveRuntime | null;
  setCognitiveRuntime(runtime: CognitiveRuntime): void;
  setSessionLauncher(launcher: SessionLauncher): void;
  attachLocationContext(ctx: Plugin.Context, cognition: CognitiveRuntime): () => void;
  configureJobsFromConfig(): void;
  applyConfigChanges(): Promise<void>;
  startBackgroundIfLeader(): Promise<boolean>;
  stop(): void;
}

interface GlobalRegistryEntry {
  runtime: AssistantRuntimeImpl;
  refCount: number;
}

const GLOBAL_REGISTRY_SYMBOL = Symbol.for("opencode-feishu-assistant:runtimes");

function getGlobalRegistry(): Map<string, GlobalRegistryEntry> {
  const g = globalThis as Record<symbol, unknown>;
  let map = g[GLOBAL_REGISTRY_SYMBOL] as Map<string, GlobalRegistryEntry> | undefined;
  if (!map) {
    map = new Map<string, GlobalRegistryEntry>();
    g[GLOBAL_REGISTRY_SYMBOL] = map;
  }
  return map;
}

class AssistantRuntimeImpl implements AssistantRuntime {
  readonly ownerId: string;
  readonly configStore: ConfigStore;
  readonly memoryFiles: MemoryFiles;
  readonly storage: AssistantStorage;
  readonly lark: LarkCliClient;
  readonly scheduler: AssistantScheduler;
  readonly cardRouter: CardActionRouter;
  readonly botRouter: BotMessageRouter;
  readonly archive: ArchiveService;
  readonly inbox: InboxService;
  readonly dailyDigest: DailyDigestService;
  readonly styleReview: StyleReviewService;
  readonly botChat: BotChatService;
  readonly smoke: SmokeTestService;
  readonly sessionMonitor: BackgroundSessionMonitor;
  readonly logger: Logger;

  private leader = false;
  private backgroundStarted = false;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private standbyTimer: ReturnType<typeof setInterval> | null = null;
  private routerRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private routerRetryAttempts = 0;
  private cognitiveRuntime: CognitiveRuntime | null = null;
  private readonly activeLocations: Array<{ ctx: Plugin.Context; cognition: CognitiveRuntime }> = [];
  private activeEventCtx: Plugin.Context | null = null;

  constructor(homeDir?: string) {
    this.ownerId = `inst_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
    this.logger = createLogger("feishu-assistant");
    this.configStore = new ConfigStore(homeDir);
    this.memoryFiles = new MemoryFiles(this.configStore.paths);
    const config = this.configStore.load();
    this.storage = new AssistantStorage(this.configStore.paths.dbPath);
    this.lark = new LarkCliClient(config.lark, { logger: this.logger.child("lark") });
    this.sessionMonitor = new BackgroundSessionMonitor(this.lark, {
      logger: this.logger.child("session-monitor"),
    });
    this.scheduler = new AssistantScheduler(this.storage, { logger: this.logger.child("scheduler") });
    this.cardRouter = new CardActionRouter(this.storage, this.lark, {
      logger: this.logger.child("cards"),
    });
    this.botRouter = new BotMessageRouter(this.storage, this.lark, {
      logger: this.logger.child("bot-router"),
    });
    this.archive = new ArchiveService(this.storage, this.lark, this.configStore, {
      logger: this.logger.child("archive"),
    });
    this.inbox = new InboxService(this.storage, this.lark, this.configStore, {
      logger: this.logger.child("inbox"),
      memoryFiles: this.memoryFiles,
    });
    this.dailyDigest = new DailyDigestService(
      this.storage,
      this.lark,
      this.configStore,
      this.archive,
      { logger: this.logger.child("daily-digest"), memoryFiles: this.memoryFiles },
    );
    this.styleReview = new StyleReviewService(this.storage, this.lark, this.configStore, {
      logger: this.logger.child("style-review"),
      memoryFiles: this.memoryFiles,
    });
    this.botChat = new BotChatService({
      storage: this.storage,
      lark: this.lark,
      logger: this.logger.child("bot-chat"),
    });
    this.smoke = new SmokeTestService(this.lark, {
      logger: this.logger.child("smoke"),
      hooks: {
        getCognition: () => this.cognitiveRuntime,
        isLeader: () => this.leader,
        isCardRouterRunning: () => this.cardRouter.isRunning(),
        getBotRouterStatus: () => this.botRouter.getStatus(),
        getTimezone: () => this.getConfig().timezone,
      },
    });

    // Wire built-in interactive card handlers, smoke Dry-Run interceptor & owner-only bot command handler
    this.smoke.registerCardInterceptor(this.cardRouter);
    this.inbox.registerCardHandlers(this.cardRouter);
    this.styleReview.registerCardHandlers(this.cardRouter);
    this.botChat.registerHandler(this.botRouter);
    this.botChat.attachRuntime({
      jobRunner: {
        runJob: async (jobId, arg) => {
          this.configureJobsFromConfig();
          const run = await this.scheduler.runNow(jobId, { manual: true, arg });
          if (run.status === "error") {
            return `error: ${run.error || "unknown error"}`;
          }
          return run.summary || run.status;
        },
        runSmokeTest: async (opts) => {
          const report = await this.smoke.run({
            sendCards: opts?.sendCards ?? true,
            checkCognition: true,
            checkLiveRouters: true,
            maxChats: opts?.maxChats ?? 2,
            dateLabel: opts?.dateLabel,
          });
          return formatSmokeReportText(report);
        },
        getStatusSummary: async () => {
          const cfg = this.getConfig();
          const stats = this.storage.getSummaryStats();
          const botStatus = this.botRouter.getStatus();
          const cardOnline = this.cardRouter.isRunning();
          const l1Ready = Boolean(this.cognitiveRuntime?.hasStatelessGeneration());
          const codebaseNames = cfg.codebases.map((c) => c.name);
          const snapshotById = new Map(this.scheduler.getSnapshots().map((j) => [j.id, j]));

          const formatModuleBadge = (enabled: boolean, jobId: string): string => {
            if (!enabled) return "⚪ 关";
            const j = snapshotById.get(jobId);
            if (!j) return "✅";
            if (j.running) return "🔄 运行中";
            if (j.lastRun?.status === "error") return `❌ 失败(${j.lastRun.consecutiveErrors})`;
            return "✅";
          };

          const lines: string[] = [
            "📊 飞书助理状态",
            "",
            "【运行态】",
            `• 角色：${this.leader ? "Leader（运行中）" : "Follower（待机）"}`,
            `• 服务：L1 ${l1Ready ? "✅" : "⚠️"} | 卡片 ${cardOnline ? "✅" : "⚠️"} | 私聊 ${botStatus.running ? "✅" : "⚪"}`,
          ];
          if (!botStatus.running && botStatus.unavailableReason) {
            lines.push(`• 私聊说明：${botStatus.unavailableReason}`);
          }

          lines.push("", "【模块配置】");

          // 1. Inbox
          const inbox = cfg.modules.inbox;
          const inboxBadge = formatModuleBadge(inbox.enabled, "inbox-poll");
          lines.push(
            inbox.enabled
              ? `• 收件箱 ${inboxBadge}（${formatIntervalHint(inbox.pollIntervalSeconds)}）`
              : `• 收件箱 ${inboxBadge}`,
          );
          if (inbox.enabled) {
            const inboxOpts = [
              `小红旗 ${inbox.flagTrigger ? "开" : "关"}`,
              `@所有人 ${inbox.includeAtAll ? "开" : "关"}`,
            ];
            if (inbox.activeHours.enabled) {
              inboxOpts.push(`时段 ${inbox.activeHours.start}-${inbox.activeHours.end}`);
            }
            lines.push(`  ${inboxOpts.join(" | ")}`);
          }

          // 2. Archive
          const archive = cfg.modules.archive;
          const archiveBadge = formatModuleBadge(archive.enabled, "archive-sync");
          lines.push(
            archive.enabled
              ? `• 归档 ${archiveBadge}（${formatCronHint(archive.syncCron)}）`
              : `• 归档 ${archiveBadge}`,
          );
          if (archive.enabled) {
            const mappedProjects = Array.from(
              new Set(
                Object.entries(archive.tagRules)
                  .filter(([, rule]) => rule.enabled !== false)
                  .map(([tag, rule]) => rule.project?.trim() || tag),
              ),
            );
            if (mappedProjects.length > 0) {
              const preview =
                mappedProjects.length <= 6
                  ? mappedProjects.join(", ")
                  : `${mappedProjects.slice(0, 6).join(", ")} 等${mappedProjects.length}项`;
              lines.push(`  项目：${preview}`);
            } else {
              lines.push("  项目：按飞书标签自动同步");
            }
            const archiveOpts = [
              `置顶 ${archive.includeShortcuts ? "开" : "关"}`,
              `保留 ${archive.retentionDays} 天`,
            ];
            if (archive.excludeTags.length > 0) {
              archiveOpts.push(`排除 ${archive.excludeTags.length} 标签`);
            }
            lines.push(`  ${archiveOpts.join(" | ")}`);
          }

          // 3. Daily Digest
          const digest = cfg.modules.dailyDigest;
          const digestBadge = formatModuleBadge(digest.enabled, "daily-digest");
          lines.push(
            digest.enabled
              ? `• 晚报 ${digestBadge}（${formatCronHint(digest.cron)}）`
              : `• 晚报 ${digestBadge}`,
          );
          if (digest.enabled) {
            lines.push(
              `  项目进展 ${digest.projectBrief.enabled ? "开" : "关"} | 个人回顾 ${digest.personalRecap.enabled ? "开" : "关"}`,
            );
          }

          // 4. Style Review
          const style = cfg.modules.styleReview;
          const styleBadge = formatModuleBadge(style.enabled, "style-review");
          lines.push(
            style.enabled
              ? `• 风格 ${styleBadge}（${formatCronHint(style.cron)}）`
              : `• 风格 ${styleBadge}`,
          );
          if (style.enabled) {
            lines.push(`  回看近 ${style.lookbackDays} 天`);
          }

          lines.push(
            "",
            "【本地代码库】",
            codebaseNames.length > 0
              ? `• ${codebaseNames.length} 个：${codebaseNames.join(", ")}`
              : "• 未配置",
            "",
            "【数据统计】",
            `• 待审：草稿 ${stats.pendingDrafts} 条 | 风格 ${stats.pendingProposals} 份`,
            `• 沉淀：消息 ${stats.archivedMessages} 条 | 文档 ${stats.projectBriefs} 份`,
          );

          return lines.join("\n");
        },
      },
    });
  }

  isLeader(): boolean {
    return this.leader;
  }

  getConfig(): AssistantConfig {
    return this.configStore.load();
  }

  getCognitiveRuntime(): CognitiveRuntime | null {
    return this.cognitiveRuntime;
  }

  setCognitiveRuntime(runtime: CognitiveRuntime): void {
    this.cognitiveRuntime = runtime;
  }

  setSessionLauncher(launcher: SessionLauncher): void {
    this.cognitiveRuntime =
      "hasStatelessGeneration" in launcher
        ? (launcher as CognitiveRuntime)
        : wrapLegacyLauncher(launcher);
  }

  attachLocationContext(ctx: Plugin.Context, cognition: CognitiveRuntime): () => void {
    const entry = { ctx, cognition };
    this.activeLocations.push(entry);
    this.activateLocation(entry);

    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      const idx = this.activeLocations.indexOf(entry);
      if (idx >= 0) {
        this.activeLocations.splice(idx, 1);
      }

      const fallback = this.activeLocations[this.activeLocations.length - 1];
      if (!fallback) {
        this.cognitiveRuntime = null;
        this.sessionMonitor.setPushAdapter(null);
        this.sessionMonitor.detachOpenCodeEvents();
        this.activeEventCtx = null;
        return;
      }

      if (this.cognitiveRuntime === cognition) {
        this.cognitiveRuntime = fallback.cognition;
        this.sessionMonitor.setPushAdapter({
          send: (params) => fallback.cognition.sendPhonePush(params),
          clear: (ids) => fallback.cognition.clearPhonePush(ids),
        });
      }
      if (this.activeEventCtx === ctx) {
        this.sessionMonitor.detachOpenCodeEvents();
        this.activeEventCtx = fallback.ctx;
        this.sessionMonitor.attachOpenCodeEvents(fallback.ctx);
      }
    };
  }

  private activateLocation(entry: { ctx: Plugin.Context; cognition: CognitiveRuntime }): void {
    this.cognitiveRuntime = entry.cognition;
    this.sessionMonitor.setPushAdapter({
      send: (params) => entry.cognition.sendPhonePush(params),
      clear: (ids) => entry.cognition.clearPhonePush(ids),
    });
    if (!this.activeEventCtx) {
      this.activeEventCtx = entry.ctx;
      this.sessionMonitor.attachOpenCodeEvents(entry.ctx);
    }
  }

  configureJobsFromConfig(): void {
    const config = this.configStore.load();

    // Job 1: Inbox watcher (3-tier: L0 filter -> L1 quick draft/skip -> L2 deep research)
    this.scheduler.register({
      id: "inbox-poll",
      description: "Poll unread & unreplied Feishu P2P / @me / @all messages",
      schedule: { type: "interval", everySeconds: config.modules.inbox.pollIntervalSeconds },
      activeHours: config.modules.inbox.activeHours,
      timezone: config.timezone,
      enabled: config.modules.inbox.enabled,
      handler: async (ctx) => {
        if (!this.cognitiveRuntime) {
          return { skipped: true, summary: "cognitive runtime not attached yet" };
        }
        const res = await this.inbox.runPollCycle(this.cognitiveRuntime, { manual: ctx.manual });
        return { summary: res.summary };
      },
      onConsecutiveErrors: async (count, lastError) => {
        if (count === 3) {
          this.logger.error("Inbox poll failed 3 times consecutively", { lastError });
          await this.lark.notifyOwnerError({
            scope: "收件箱轮询连续失败 (inbox-poll)",
            message: lastError,
            detail: "已连续失败 3 次，请检查网络或 lark-cli 登录状态。",
            dedupeKey: "job-err:inbox-poll",
            cooldownMs: 30 * 60 * 1000,
          });
        }
      },
    });

    // Job 2: Feed-Tag & optional pinned-shortcut group archive sync
    this.scheduler.register({
      id: "archive-sync",
      description: "Incrementally sync watched Feishu groups (auto-discovered via Feed Tags & optional shortcuts) into SQLite FTS5",
      schedule: {
        type: "cron",
        cron: config.modules.archive.syncCron,
        timezone: config.timezone,
      },
      enabled: config.modules.archive.enabled,
      handler: async () => {
        const res = await this.archive.syncWatchedChats({ pruneExpired: true });
        return {
          summary: `tags=${res.discoveredFromTags} synced=${res.syncedChats} inserted=${res.totalInserted} pruned=${res.prunedExpired} errors=${res.errors.length}`,
        };
      },
      onConsecutiveErrors: async (count, lastError) => {
        if (count === 3) {
          this.logger.error("Archive sync failed 3 times consecutively", { lastError });
          await this.lark.notifyOwnerError({
            scope: "项目群归档同步连续失败 (archive-sync)",
            message: lastError,
            detail: "已连续失败 3 次，请检查网络或 lark-cli 权限。",
            dedupeKey: "job-err:archive-sync",
            cooldownMs: 60 * 60 * 1000,
          });
        }
      },
    });

    // Job 3: Dual-track daily digest (L1 stateless structured generation)
    this.scheduler.register({
      id: "daily-digest",
      description: "Dual-track daily digest: living project briefs + personal daily work recap",
      schedule: {
        type: "cron",
        cron: config.modules.dailyDigest.cron,
        timezone: config.timezone,
      },
      enabled: config.modules.dailyDigest.enabled,
      handler: async (ctx) => {
        if (!this.cognitiveRuntime) {
          return { skipped: true, summary: "cognitive runtime not attached yet" };
        }
        const res = await this.dailyDigest.runDailyDigestCycle(
          this.cognitiveRuntime,
          ctx.arg ? { dateLabel: ctx.arg } : undefined,
        );
        return { summary: res.summary };
      },
      onConsecutiveErrors: async (count, lastError) => {
        if (count === 1) {
          this.logger.error("Daily digest failed", { lastError });
          await this.lark.notifyOwnerError({
            scope: "每日晚报任务执行失败 (daily-digest)",
            message: lastError,
            detail: "今日定时晚报未能正常完成，可在 OpenCode 手动执行 /feishu-digest 重试。",
            dedupeKey: "job-err:daily-digest",
            cooldownMs: 10 * 60 * 1000,
          });
        }
      },
    });

    // Job 4: Weekly style self-evolution review (L1 stateless structured generation)
    this.scheduler.register({
      id: "style-review",
      description: "Weekly reply style & triage feedback review with Feishu card confirmation",
      schedule: {
        type: "cron",
        cron: config.modules.styleReview.cron,
        timezone: config.timezone,
      },
      enabled: config.modules.styleReview.enabled,
      handler: async () => {
        if (!this.cognitiveRuntime) {
          return { skipped: true, summary: "cognitive runtime not attached yet" };
        }
        const res = await this.styleReview.runStyleReviewCycle(this.cognitiveRuntime);
        return { summary: res.summary };
      },
      onConsecutiveErrors: async (count, lastError) => {
        if (count === 1) {
          this.logger.error("Style review failed", { lastError });
          await this.lark.notifyOwnerError({
            scope: "每周风格自进化任务失败 (style-review)",
            message: lastError,
            detail: "可在 OpenCode 手动执行 /feishu-style 重试。",
            dedupeKey: "job-err:style-review",
            cooldownMs: 10 * 60 * 1000,
          });
        }
      },
    });
  }

  async startBackgroundIfLeader(): Promise<boolean> {
    if (this.backgroundStarted) return true;

    const acquired = this.storage.acquireOrRenewLease(LEASE_KEY, this.ownerId, LEASE_TTL_MS);
    if (!acquired) {
      this.leader = false;
      this.logger.info("Another process holds the leader lease; running in follower mode (will auto-promote when lease expires)", {
        ownerId: this.ownerId,
      });
      this.ensureStandbyElectionTimer();
      return false;
    }

    this.clearStandbyElectionTimer();
    this.leader = true;
    this.backgroundStarted = true;
    this.configureJobsFromConfig();

    this.renewTimer = setInterval(() => {
      const ok = this.storage.acquireOrRenewLease(LEASE_KEY, this.ownerId, LEASE_TTL_MS);
      if (!ok) {
        this.logger.warn("Lost leader lease; pausing background services", {
          ownerId: this.ownerId,
        });
        this.stopBackgroundOnly();
        this.ensureStandbyElectionTimer();
      }
    }, LEASE_RENEW_MS);
    this.renewTimer.unref?.();

    this.scheduler.start();
    await this.ensureEventRoutersRunning();

    return true;
  }

  async applyConfigChanges(): Promise<void> {
    this.configureJobsFromConfig();
    if (!this.backgroundStarted) return;

    const config = this.configStore.load();
    if (config.modules.botChat.enabled) {
      await this.ensureEventRoutersRunning();
    } else if (this.botRouter.getStatus().running) {
      this.botRouter.stop();
    }
  }

  private async ensureEventRoutersRunning(): Promise<void> {
    if (!this.backgroundStarted) return;
    let needsRetry = false;
    const errors: string[] = [];

    if (!this.cardRouter.isRunning()) {
      try {
        await this.cardRouter.start();
      } catch (err) {
        needsRetry = true;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`cardRouter: ${msg}`);
        this.logger.warn("CardActionRouter deferred (lark-cli not ready yet); will retry", {
          error: msg,
        });
      }
    }

    const config = this.configStore.load();
    const botStatus = this.botRouter.getStatus();
    if (config.modules.botChat.enabled && !botStatus.running && !botStatus.unavailableReason) {
      try {
        await this.botRouter.start();
      } catch (err) {
        needsRetry = true;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`botRouter: ${msg}`);
        this.logger.warn("BotMessageRouter deferred (lark-cli not ready yet); will retry", {
          error: msg,
        });
      }
    }

    if (!needsRetry) {
      this.routerRetryAttempts = 0;
      this.clearRouterRetryTimer();
      return;
    }

    this.routerRetryAttempts += 1;
    if (this.routerRetryAttempts === 3) {
      void this.lark.notifyOwnerError({
        scope: "飞书长连接事件监听启动失败",
        message: errors.join("；"),
        detail: "后台将继续自动重试连接，请检查网络或 lark-cli 登录状态。",
        dedupeKey: "event-routers-start-err",
        cooldownMs: 30 * 60 * 1000,
      });
    }

    if (!this.routerRetryTimer && this.backgroundStarted) {
      const delayMs = Math.min(60_000, 15_000 * this.routerRetryAttempts);
      this.routerRetryTimer = setTimeout(() => {
        this.routerRetryTimer = null;
        void this.ensureEventRoutersRunning();
      }, delayMs);
      this.routerRetryTimer.unref?.();
    }
  }

  private clearRouterRetryTimer(): void {
    if (this.routerRetryTimer) {
      clearTimeout(this.routerRetryTimer);
      this.routerRetryTimer = null;
    }
  }

  private ensureStandbyElectionTimer(): void {
    if (this.standbyTimer || this.backgroundStarted) return;
    this.standbyTimer = setInterval(() => {
      if (this.backgroundStarted) {
        this.clearStandbyElectionTimer();
        return;
      }
      void this.startBackgroundIfLeader().catch((err) => {
        this.logger.warn("Standby leader election attempt failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, LEASE_RENEW_MS);
    this.standbyTimer.unref?.();
  }

  private clearStandbyElectionTimer(): void {
    if (this.standbyTimer) {
      clearInterval(this.standbyTimer);
      this.standbyTimer = null;
    }
  }

  private stopBackgroundOnly(): void {
    this.clearRouterRetryTimer();
    this.routerRetryAttempts = 0;
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
    this.scheduler.stop();
    this.cardRouter.stop();
    this.botRouter.stop();
    this.backgroundStarted = false;
    if (this.leader) {
      try {
        this.storage.releaseLease(LEASE_KEY, this.ownerId);
      } catch {
        // ignore during shutdown
      }
      this.leader = false;
    }
  }

  stop(): void {
    this.clearStandbyElectionTimer();
    this.stopBackgroundOnly();
    this.sessionMonitor.stop();
    this.storage.close();
  }
}

export function acquireSharedRuntime(homeDir?: string): {
  runtime: AssistantRuntime;
  release: () => void;
} {
  const store = new ConfigStore(homeDir);
  const key = store.paths.homeDir;
  const registry = getGlobalRegistry();

  let entry = registry.get(key);
  if (!entry) {
    entry = { runtime: new AssistantRuntimeImpl(key), refCount: 0 };
    registry.set(key, entry);
  }
  entry.refCount += 1;

  let released = false;
  return {
    runtime: entry.runtime,
    release: () => {
      if (released) return;
      released = true;
      const current = registry.get(key);
      if (!current) return;
      current.refCount -= 1;
      if (current.refCount <= 0) {
        registry.delete(key);
        current.runtime.stop();
      }
    },
  };
}
