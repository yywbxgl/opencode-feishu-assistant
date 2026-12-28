import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantScheduler, isWithinActiveHours } from "../src/core/scheduler.js";
import { AssistantStorage } from "../src/core/storage.js";

describe("AssistantScheduler & ActiveHours", () => {
  const stores: AssistantStorage[] = [];

  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
  });

  it("evaluates active hours and weekday restrictions accurately", () => {
    const cfg = {
      enabled: true,
      start: "08:30",
      end: "22:00",
      weekdaysOnly: true,
    };

    // 2026-12-25 is Friday; 10:00+08:00 -> inside window
    expect(isWithinActiveHours(cfg, new Date("2026-12-25T02:00:00Z"), "Asia/Shanghai")).toBe(true);
    // 2026-12-25 22:30+08:00 -> outside window
    expect(isWithinActiveHours(cfg, new Date("2026-12-25T14:30:00Z"), "Asia/Shanghai")).toBe(false);
    // 2026-12-26 is Saturday; 10:00+08:00 -> blocked by weekdaysOnly
    expect(isWithinActiveHours(cfg, new Date("2026-12-26T02:00:00Z"), "Asia/Shanghai")).toBe(false);
  });

  it("prevents overlapping runs and tracks consecutive error alerts", async () => {
    const storage = new AssistantStorage(":memory:");
    stores.push(storage);
    const scheduler = new AssistantScheduler(storage);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const onError = vi.fn();
    let callCount = 0;

    scheduler.register({
      id: "inbox-poll",
      description: "Poll inbox",
      schedule: { type: "interval", everySeconds: 60 },
      enabled: true,
      handler: async () => {
        callCount += 1;
        if (callCount === 1) {
          await firstGate;
          return { summary: "polled 1" };
        }
        throw new Error("network down");
      },
      onConsecutiveErrors: onError,
    });

    const p1 = scheduler.runNow("inbox-poll");
    const pOverlap = await scheduler.runNow("inbox-poll");
    expect(pOverlap.status).toBe("skipped");

    releaseFirst();
    const r1 = await p1;
    expect(r1.status).toBe("ok");
    expect(r1.summary).toBe("polled 1");

    const r2 = await scheduler.runNow("inbox-poll");
    expect(r2.status).toBe("error");
    expect(r2.consecutiveErrors).toBe(1);
    expect(onError).toHaveBeenCalledWith(1, "network down");

    const snapshots = scheduler.getSnapshots();
    expect(snapshots[0]?.lastRun?.consecutiveErrors).toBe(1);
  });
});
