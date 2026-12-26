import crypto from "node:crypto";
import type { AssistantConfig } from "../config/schema.js";
import { ConfigStore } from "../config/store.js";
import { ArchiveService } from "../modules/archive/service.js";
import { DailyDigestService } from "../modules/daily-digest/service.js";
import { InboxService, type SessionLauncher } from "../modules/inbox/service.js";
import { StyleReviewService } from "../modules/style-review/service.js";
import { BackgroundSessionMonitor } from "../opencode/session-monitor.js";
import { CardActionRouter } from "./card-router.js";
import { LarkCliClient } from "./lark-client.js";
import { createLogger, type Logger } from "./logger.js";
import { AssistantScheduler } from "./scheduler.js";
import { AssistantStorage } from "./storage.js";

const LEASE_KEY = "feishu-assistant-leader";
const LEASE_TTL_MS = 30_000;
const LEASE_RENEW_MS = 10_000;

export interface AssistantRuntime {
  readonly ownerId: string;
  readonly configStore: ConfigStore;
  readonly storage: AssistantStorage;
  readonly lark: LarkCliClient;
  readonly scheduler: AssistantScheduler;
  readonly cardRouter: CardActionRouter;
  readonly archive: ArchiveService;
  readonly inbox: InboxService;
  readonly dailyDigest: DailyDigestService;
  readonly styleReview: StyleReviewService;
  readonly sessionMonitor: BackgroundSessionMonitor;
  readonly logger: Logger;
  isLeader(): boolean;
  getConfig(): AssistantConfig;
  setSessionLauncher(launcher: SessionLauncher): void;
  configureJobsFromConfig(): void;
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
  readonly storage: AssistantStorage;
  readonly lark: LarkCliClient;
  readonly scheduler: AssistantScheduler;
  readonly cardRouter: CardActionRouter;
  readonly archive: ArchiveService;
  readonly inbox: InboxService;
  readonly dailyDigest: DailyDigestService;
  readonly styleReview: StyleReviewService;
  readonly sessionMonitor: BackgroundSessionMonitor;
  readonly logger: Logger;

  private leader = false;
  private backgroundStarted = false;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private sessionLauncher: SessionLauncher | null = null;

  constructor(homeDir?: string) {
    this.ownerId = `inst_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
    this.logger = createLogger("feishu-assistant");
    this.configStore = new ConfigStore(homeDir);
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
    this.archive = new ArchiveService(this.storage, this.lark, this.configStore, {
      logger: this.logger.child("archive"),
    });
    this.inbox = new InboxService(this.storage, this.lark, this.configStore, {
      logger: this.logger.child("inbox"),
    });
    this.dailyDigest = new DailyDigestService(
      this.storage,
      this.lark,
      this.configStore,
      this.archive,
      { logger: this.logger.child("daily-digest") },
    );
    this.styleReview = new StyleReviewService(this.storage, this.lark, this.configStore, {
      logger: this.logger.child("style-review"),
    });

    // Wire built-in interactive card handlers (draft approval + style one-click apply)
    this.inbox.registerCardHandlers(this.cardRouter);
    this.styleReview.registerCardHandlers(this.cardRouter);
  }

  isLeader(): boolean {
    return this.leader;
  }

  getConfig(): AssistantConfig {
    return this.configStore.load();
  }

  setSessionLauncher(launcher: SessionLauncher): void {
    this.sessionLauncher = launcher;
  }

  configureJobsFromConfig(): void {
    const config = this.configStore.load();

    // Job 1: Inbox watcher
    this.scheduler.register({
      id: "inbox-poll",
      description: "Poll unread & unreplied Feishu P2P / @me / @all messages",
      schedule: { type: "interval", everySeconds: config.modules.inbox.pollIntervalSeconds },
      activeHours: config.modules.inbox.activeHours,
      enabled: config.modules.inbox.enabled,
      handler: async () => {
        if (!this.sessionLauncher) {
          return { skipped: true, summary: "session launcher not attached yet" };
        }
        const res = await this.inbox.runPollCycle(this.sessionLauncher);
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

    // Job 2: Tiered / Feed-Tag watched group archive sync
    this.scheduler.register({
      id: "archive-sync",
      description: "Incrementally sync watched Feishu groups (auto-discovered via Feed Tags) into SQLite FTS5",
      schedule: {
        type: "cron",
        cron: config.modules.archive.syncCron,
        timezone: config.modules.archive.timezone,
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

    // Job 3: Dual-track daily digest (Project briefs Card 2.0 + Personal work recap Markdown)
    this.scheduler.register({
      id: "daily-digest",
      description: "Dual-track daily digest: living project briefs + personal daily work recap",
      schedule: {
        type: "cron",
        cron: config.modules.dailyDigest.cron,
        timezone: config.modules.dailyDigest.timezone,
      },
      enabled: config.modules.dailyDigest.enabled,
      handler: async () => {
        if (!this.sessionLauncher) {
          return { skipped: true, summary: "session launcher not attached yet" };
        }
        const res = await this.dailyDigest.runDailyDigestCycle(this.sessionLauncher);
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

    // Job 4: Weekly style self-evolution review
    this.scheduler.register({
      id: "style-review",
      description: "Weekly reply style & triage feedback review with Feishu card confirmation",
      schedule: {
        type: "cron",
        cron: config.modules.styleReview.cron,
        timezone: config.modules.styleReview.timezone,
      },
      enabled: config.modules.styleReview.enabled,
      handler: async () => {
        if (!this.sessionLauncher) {
          return { skipped: true, summary: "session launcher not attached yet" };
        }
        const res = await this.styleReview.runStyleReviewCycle(this.sessionLauncher);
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
      this.logger.info("Another process holds the leader lease; running in follower mode", {
        ownerId: this.ownerId,
      });
      return false;
    }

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
      }
    }, LEASE_RENEW_MS);
    this.renewTimer.unref?.();

    this.scheduler.start();

    try {
      await this.cardRouter.start();
    } catch (err) {
      this.logger.warn("CardActionRouter deferred (lark-cli not ready yet)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return true;
  }

  private stopBackgroundOnly(): void {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
    this.scheduler.stop();
    this.cardRouter.stop();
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
