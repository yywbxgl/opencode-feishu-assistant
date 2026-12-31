import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CognitiveRuntime } from "../src/core/cognition.js";
import { acquireSharedRuntime, formatCronHint, formatIntervalHint } from "../src/core/coordinator.js";

describe("RuntimeCoordinator (cross-location singleton)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shares one runtime instance across multiple locations and cleans up on last release", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-coord-"));
    tempDirs.push(dir);

    const first = acquireSharedRuntime(dir);
    const second = acquireSharedRuntime(dir);

    expect(first.runtime).toBe(second.runtime);
    expect(first.runtime.ownerId).toBe(second.runtime.ownerId);

    // Releasing first keeps runtime alive for second
    first.release();
    expect(second.runtime.storage.getKv("probe")).toBeNull();
    second.runtime.storage.setKv("probe", "alive");
    expect(second.runtime.storage.getKv("probe")).toBe("alive");

    // Releasing second closes cleanly and next acquire creates a fresh instance
    second.release();
    const third = acquireSharedRuntime(dir);
    expect(third.runtime).not.toBe(first.runtime);
    expect(third.runtime.storage.getKv("probe")).toBe("alive");
    third.release();
  });

  it("fails over cognitiveRuntime and event subscription to surviving location when one location detaches", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-coord-multi-"));
    tempDirs.push(dir);
    const { runtime, release } = acquireSharedRuntime(dir);

    const makeCtx = () =>
      ({
        event: {
          subscribe: vi.fn(async function* ({ signal }: { signal?: AbortSignal }) {
            while (!signal?.aborted) {
              await new Promise((r) => setTimeout(r, 10));
            }
          }),
        },
      }) as unknown as Plugin.Context;

    const makeCog = (tag: string): CognitiveRuntime => ({
      hasStatelessGeneration: () => true,
      generateText: vi.fn(async () => ({ text: tag })),
      generateStructured: vi.fn(),
      classify: vi.fn(async () => ({ value: tag })),
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
      createAndPrompt: vi.fn(async () => ({ sessionId: tag })),
    });

    const ctxA = makeCtx();
    const cogA = makeCog("A");
    const ctxB = makeCtx();
    const cogB = makeCog("B");

    const detachA = runtime.attachLocationContext(ctxA, cogA);
    const detachB = runtime.attachLocationContext(ctxB, cogB);
    expect(runtime.getCognitiveRuntime()).toBe(cogB);

    // Detaching B must restore cogA instead of leaving dead cogB attached
    detachB();
    expect(runtime.getCognitiveRuntime()).toBe(cogA);

    // Re-attaching B and detaching A must switch event subscription cleanly onto ctxB
    const detachB2 = runtime.attachLocationContext(ctxB, cogB);
    detachA();
    expect(runtime.getCognitiveRuntime()).toBe(cogB);
    expect(ctxB.event.subscribe).toHaveBeenCalledTimes(1);

    detachB2();
    expect(runtime.getCognitiveRuntime()).toBeNull();
    release();
  });

  it("retries deferred event router startup until ready and dynamically toggles botRouter on applyConfigChanges", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-coord-retry-"));
      tempDirs.push(dir);
      const { runtime, release } = acquireSharedRuntime(dir);
      try {
        let cardAttempts = 0;
        let cardActive = false;
        let botActive = false;

        vi.spyOn(runtime.cardRouter, "isRunning").mockImplementation(() => cardActive);
        vi.spyOn(runtime.cardRouter, "start").mockImplementation(async () => {
          cardAttempts += 1;
          if (cardAttempts === 1) {
            throw new Error("lark-cli network not ready yet");
          }
          cardActive = true;
        });
        vi.spyOn(runtime.cardRouter, "stop").mockImplementation(() => {
          cardActive = false;
        });

        vi.spyOn(runtime.botRouter, "getStatus").mockImplementation(() => ({
          running: botActive,
          unavailableReason: null,
          reconnectAttempt: 0,
        }));
        const botStartSpy = vi.spyOn(runtime.botRouter, "start").mockImplementation(async () => {
          botActive = true;
        });
        const botStopSpy = vi.spyOn(runtime.botRouter, "stop").mockImplementation(() => {
          botActive = false;
        });

        // Initial leader start: cardRouter fails once -> schedules retry
        const started = await runtime.startBackgroundIfLeader();
        expect(started).toBe(true);
        expect(cardAttempts).toBe(1);
        expect(cardActive).toBe(false);
        expect(botActive).toBe(true);

        // Advance timer 15s -> deferred retry succeeds automatically!
        await vi.advanceTimersByTimeAsync(15_000);
        expect(cardAttempts).toBe(2);
        expect(cardActive).toBe(true);

        // Dynamically disable botChat -> applyConfigChanges stops botRouter immediately
        runtime.configStore.update((cfg) => {
          cfg.modules.botChat.enabled = false;
        });
        await runtime.applyConfigChanges();
        expect(botStopSpy).toHaveBeenCalledTimes(1);
        expect(botActive).toBe(false);

        // Re-enable botChat -> applyConfigChanges starts botRouter back up
        runtime.configStore.update((cfg) => {
          cfg.modules.botChat.enabled = true;
          cfg.modules.inbox.flagTrigger = true;
          cfg.modules.archive.tagRules = {
            "Project Demo": { project: "DEMO", enabled: true, includeBots: false },
          };
          cfg.codebases = [{ name: "demo-repo", path: "/tmp/demo-repo", keywords: ["DEMO"], description: "" }];
        });
        await runtime.applyConfigChanges();
        expect(botStartSpy).toHaveBeenCalledTimes(2);
        expect(botActive).toBe(true);

        // Verify Bot DM '状态' returns complete status summary (listeners, flagTrigger, archive rules, codebases, jobs)
        vi.spyOn(runtime.lark, "getSelfIdentity").mockResolvedValue({
          openId: "ou_owner",
          userName: "Demo Owner",
          botAvailable: true,
          appId: "cli_demo",
        });
        const sendTextSpy = vi
          .spyOn(runtime.lark, "sendTextAsBot")
          .mockResolvedValue({ message_id: "om_status_reply" });
        const statusReply = await runtime.botChat.handleOwnerMessage({
          eventId: "evt_status_1",
          messageId: "om_status_in",
          chatId: "oc_bot_dm",
          chatType: "p2p",
          senderId: "ou_owner",
          senderType: "user",
          messageType: "text",
          content: "状态",
          replyTo: null,
          rootId: null,
          threadId: null,
          createTime: "1735600000000",
          raw: {},
        });
        expect(statusReply.ok).toBe(true);
        expect(sendTextSpy).toHaveBeenCalledTimes(1);
        expect(statusReply.replyText).toContain("【运行态】");
        expect(statusReply.replyText).toContain("卡片 ✅");
        expect(statusReply.replyText).toContain("【模块配置】");
        expect(statusReply.replyText).toContain("收件箱 ✅（每 1 分钟）");
        expect(statusReply.replyText).toContain("小红旗 开 | @所有人 开");
        expect(statusReply.replyText).toContain("归档 ✅（每 15 分钟）");
        expect(statusReply.replyText).toContain("项目：DEMO");
        expect(statusReply.replyText).toContain("置顶 关 | 保留 180 天");
        expect(statusReply.replyText).toContain("晚报 ✅（每天 22:00）");
        expect(statusReply.replyText).toContain("风格 ✅（每周五 14:00）");
        expect(statusReply.replyText).toContain("1 个：demo-repo");
        expect(statusReply.replyText).toContain("【数据统计】");
        expect(statusReply.replyText).not.toContain("【定时任务】");

        expect(formatIntervalHint(30)).toBe("每 30 秒");
        expect(formatIntervalHint(60)).toBe("每 1 分钟");
        expect(formatIntervalHint(3600)).toBe("每 1 小时");
        expect(formatCronHint("*/15 * * * *")).toBe("每 15 分钟");
        expect(formatCronHint("0 22 * * *")).toBe("每天 22:00");
        expect(formatCronHint("30 9 * * 1-5")).toBe("工作日 09:30");
        expect(formatCronHint("0 14 * * 5")).toBe("每周五 14:00");
        expect(formatCronHint("0 9 1 * *")).toBe("0 9 1 * *");
      } finally {
        release();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
