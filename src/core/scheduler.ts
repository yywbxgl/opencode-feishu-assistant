import { Cron } from "croner";
import type { ActiveHoursConfig } from "../config/schema.js";
import { createLogger, type Logger } from "./logger.js";
import type { AssistantStorage, JobRunRecord } from "./storage.js";

export interface JobContext {
  jobId: string;
  now: Date;
  manual: boolean;
  arg?: string;
}

export interface JobResult {
  summary?: string;
  skipped?: boolean;
  meta?: Record<string, unknown>;
}

export interface ScheduledJobDefinition {
  id: string;
  description: string;
  /** Either a 5-field cron expression or an interval in seconds */
  schedule: { type: "cron"; cron: string; timezone: string } | { type: "interval"; everySeconds: number };
  activeHours?: ActiveHoursConfig;
  timezone?: string;
  enabled: boolean;
  handler: (ctx: JobContext) => Promise<JobResult | void>;
  onConsecutiveErrors?: (count: number, lastError: string) => Promise<void> | void;
}

export interface JobRuntimeSnapshot {
  id: string;
  description: string;
  enabled: boolean;
  running: boolean;
  nextRunAt: string | null;
  lastRun?: JobRunRecord;
}

export function isWithinActiveHours(
  config: ActiveHoursConfig | undefined,
  now = new Date(),
  timezone = "Asia/Shanghai",
): boolean {
  if (!config || !config.enabled) return true;

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const parts = formatter.formatToParts(now);
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");

  if (config.weekdaysOnly && (weekday === "Sat" || weekday === "Sun")) {
    return false;
  }

  const [startH = 0, startM = 0] = config.start.split(":").map(Number);
  const [endH = 23, endM = 59] = config.end.split(":").map(Number);
  const currentMins = (hour === 24 ? 0 : hour) * 60 + minute;
  const startMins = startH * 60 + startM;
  const endMins = endH * 60 + endM;

  if (startMins <= endMins) {
    return currentMins >= startMins && currentMins < endMins;
  }
  // Overnight window (e.g., 22:00 -> 06:00)
  return currentMins >= startMins || currentMins < endMins;
}

interface ManagedJob {
  def: ScheduledJobDefinition;
  running: boolean;
  consecutiveErrors: number;
  runCount: number;
  cronHandle?: Cron;
  intervalHandle?: ReturnType<typeof setInterval>;
}

export class AssistantScheduler {
  private readonly jobs = new Map<string, ManagedJob>();
  private readonly storage: AssistantStorage;
  private readonly logger: Logger;
  private started = false;

  constructor(storage: AssistantStorage, opts?: { logger?: Logger }) {
    this.storage = storage;
    this.logger = opts?.logger ?? createLogger("scheduler");
  }

  register(def: ScheduledJobDefinition): void {
    const existingManaged = this.jobs.get(def.id);
    if (existingManaged) {
      const prev = existingManaged.def;
      const scheduleChanged =
        prev.enabled !== def.enabled ||
        prev.schedule.type !== def.schedule.type ||
        (prev.schedule.type === "cron" &&
          def.schedule.type === "cron" &&
          (prev.schedule.cron !== def.schedule.cron ||
            prev.schedule.timezone !== def.schedule.timezone)) ||
        (prev.schedule.type === "interval" &&
          def.schedule.type === "interval" &&
          prev.schedule.everySeconds !== def.schedule.everySeconds);
      existingManaged.def = def;
      if (this.started && scheduleChanged) {
        if (def.enabled) {
          this.armJob(existingManaged);
        } else {
          this.disarmJob(existingManaged);
        }
      }
      return;
    }

    const existing = this.storage.listJobRuns().find((r) => r.jobId === def.id);
    const managed: ManagedJob = {
      def,
      running: false,
      consecutiveErrors: existing?.consecutiveErrors ?? 0,
      runCount: existing?.runCount ?? 0,
    };
    this.jobs.set(def.id, managed);

    if (this.started && def.enabled) {
      this.armJob(managed);
    }
  }

  unregister(jobId: string): void {
    const managed = this.jobs.get(jobId);
    if (!managed) return;
    this.disarmJob(managed);
    this.jobs.delete(jobId);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const managed of this.jobs.values()) {
      if (managed.def.enabled) {
        this.armJob(managed);
      }
    }
    this.logger.info("Scheduler started", { jobCount: this.jobs.size });
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    for (const managed of this.jobs.values()) {
      this.disarmJob(managed);
    }
    this.logger.info("Scheduler stopped");
  }

  async runNow(
    jobId: string,
    opts?: { manual?: boolean; now?: Date; arg?: string },
  ): Promise<JobRunRecord & { meta?: Record<string, unknown> }> {
    const managed = this.jobs.get(jobId);
    if (!managed) {
      throw new Error(`Unknown scheduled job: ${jobId}`);
    }
    return this.executeJob(managed, opts?.manual ?? true, opts?.now ?? new Date(), opts?.arg);
  }

  getSnapshots(): JobRuntimeSnapshot[] {
    const storedMap = new Map(this.storage.listJobRuns().map((r) => [r.jobId, r]));
    return Array.from(this.jobs.values()).map((m) => ({
      id: m.def.id,
      description: m.def.description,
      enabled: m.def.enabled,
      running: m.running,
      nextRunAt: m.cronHandle?.nextRun()?.toISOString() ?? null,
      lastRun: storedMap.get(m.def.id),
    }));
  }

  private armJob(managed: ManagedJob): void {
    this.disarmJob(managed);
    if (managed.def.schedule.type === "cron") {
      managed.cronHandle = new Cron(
        managed.def.schedule.cron,
        { timezone: managed.def.schedule.timezone },
        () => {
          void this.executeJob(managed, false, new Date());
        },
      );
    } else {
      const ms = managed.def.schedule.everySeconds * 1000;
      managed.intervalHandle = setInterval(() => {
        void this.executeJob(managed, false, new Date());
      }, ms);
      managed.intervalHandle.unref?.();
    }
  }

  private disarmJob(managed: ManagedJob): void {
    if (managed.cronHandle) {
      managed.cronHandle.stop();
      managed.cronHandle = undefined;
    }
    if (managed.intervalHandle) {
      clearInterval(managed.intervalHandle);
      managed.intervalHandle = undefined;
    }
  }

  private async executeJob(
    managed: ManagedJob,
    manual: boolean,
    now: Date,
    arg?: string,
  ): Promise<JobRunRecord & { meta?: Record<string, unknown> }> {
    const startedAt = now.toISOString();

    // Non-reentrant guard
    if (managed.running) {
      const skipped: JobRunRecord = {
        jobId: managed.def.id,
        status: "skipped",
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        summary: "Previous run still in progress",
        error: null,
        consecutiveErrors: managed.consecutiveErrors,
        runCount: managed.runCount,
      };
      this.logger.warn("Skipping overlapping job run", { jobId: managed.def.id });
      return skipped;
    }

    // Active hours check (manual runs bypass active hours)
    if (!manual && !isWithinActiveHours(managed.def.activeHours, now, managed.def.timezone)) {
      const skipped: JobRunRecord = {
        jobId: managed.def.id,
        status: "skipped",
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        summary: "Outside active hours window",
        error: null,
        consecutiveErrors: managed.consecutiveErrors,
        runCount: managed.runCount,
      };
      this.storage.recordJobRun(skipped);
      return skipped;
    }

    managed.running = true;
    const t0 = Date.now();
    this.storage.recordJobRun({
      jobId: managed.def.id,
      status: "running",
      startedAt,
      finishedAt: null,
      durationMs: null,
      summary: "",
      error: null,
      consecutiveErrors: managed.consecutiveErrors,
      runCount: managed.runCount,
    });

    try {
      const res = await managed.def.handler({ jobId: managed.def.id, now, manual, arg });
      const durationMs = Date.now() - t0;
      managed.runCount += 1;
      managed.consecutiveErrors = 0;

      const record: JobRunRecord = {
        jobId: managed.def.id,
        status: res?.skipped ? "skipped" : "ok",
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs,
        summary: res?.summary ?? "",
        error: null,
        consecutiveErrors: 0,
        runCount: managed.runCount,
      };
      this.storage.recordJobRun(record);
      return { ...record, meta: res?.meta };
    } catch (err) {
      const durationMs = Date.now() - t0;
      const errMsg = err instanceof Error ? err.message : String(err);
      managed.runCount += 1;
      managed.consecutiveErrors += 1;

      const record: JobRunRecord = {
        jobId: managed.def.id,
        status: "error",
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs,
        summary: "",
        error: errMsg,
        consecutiveErrors: managed.consecutiveErrors,
        runCount: managed.runCount,
      };
      this.storage.recordJobRun(record);
      this.logger.error("Scheduled job failed", {
        jobId: managed.def.id,
        consecutiveErrors: managed.consecutiveErrors,
        error: errMsg,
      });

      if (managed.def.onConsecutiveErrors) {
        try {
          await managed.def.onConsecutiveErrors(managed.consecutiveErrors, errMsg);
        } catch (hookErr) {
          this.logger.error("Job error hook failed", {
            jobId: managed.def.id,
            error: hookErr instanceof Error ? hookErr.message : String(hookErr),
          });
        }
      }
      return record;
    } finally {
      managed.running = false;
    }
  }
}
