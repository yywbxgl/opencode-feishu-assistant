import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LarkCliClient, resolveSessionResourceDir, type LarkCommandRunner } from "../src/core/lark-client.js";
import { BackgroundSessionMonitor } from "../src/opencode/session-monitor.js";

describe("BackgroundSessionMonitor", () => {
  const monitors: BackgroundSessionMonitor[] = [];

  afterEach(() => {
    for (const m of monitors.splice(0)) m.stop();
  });

  function makeHarness(watchdogMs?: Record<string, number>) {
    const alerts: string[] = [];
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args, opts) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_1",
            identities: {
              user: { available: true, openId: "ou_owner", userName: "Owner" },
              bot: { available: true },
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-send") && args.includes("--text")) {
        alerts.push(opts.stdinText ?? "");
        return { code: 0, stdout: '{"ok":true,"data":{"message_id":"om_alert"}}', stderr: "", timedOut: false };
      }
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo", retryTransientTimeouts: false }, { runner });
    const monitor = new BackgroundSessionMonitor(lark, { watchdogMs });
    monitors.push(monitor);
    return { alerts, monitor };
  }

  it("alerts owner on launch failure, model execution failure, retry, permission stall, and non-user interrupt", async () => {
    const { alerts, monitor } = makeHarness({ triage: 0 });

    // 1. Launch failure
    await monitor.reportLaunchFailure({
      taskType: "triage",
      title: "[飞书分诊] Alice: 接口报错",
      error: new Error("provider not configured"),
    });

    // 2. Execution failure on tracked triage session (and ignore unrelated coding sessions)
    monitor.trackSession({
      sessionId: "ses_triage_1",
      taskType: "triage",
      title: "[飞书分诊] Bob: 帮忙看下构建",
    });
    await monitor.handleEvent({
      type: "session.execution.failed",
      data: { sessionID: "ses_unrelated", error: { type: "api", message: "ignore me" } },
    });
    await monitor.handleEvent({
      type: "session.retry.scheduled",
      data: {
        sessionID: "ses_triage_1",
        attempt: 2,
        error: { type: "rate_limit", status: 429, message: "Too Many Requests" },
      },
    });
    await monitor.handleEvent({
      type: "permission.asked",
      data: {
        sessionID: "ses_triage_1",
        action: "shell",
        resources: ["git status"],
      },
    });
    await monitor.handleEvent({
      type: "session.execution.failed",
      data: {
        sessionID: "ses_triage_1",
        error: { type: "auth", status: 401, message: "Token expired" },
      },
    });
    expect(monitor.getTrackedCount()).toBe(0);

    // 3. Unexpected interruption alerts; user-initiated interruption stays silent
    monitor.trackSession({
      sessionId: "ses_digest_1",
      taskType: "digest",
      title: "[每日晚报] 2026-12-27",
    });
    await monitor.handleEvent({
      type: "session.execution.interrupted",
      data: { sessionID: "ses_digest_1", reason: "shutdown" },
    });

    monitor.trackSession({
      sessionId: "ses_digest_2",
      taskType: "digest",
      title: "[每日晚报] 2026-12-27",
    });
    await monitor.handleEvent({
      type: "session.execution.interrupted",
      data: { sessionID: "ses_digest_2", reason: "user" },
    });

    expect(alerts).toHaveLength(5);
    expect(alerts[0]).toContain("收件箱回复草拟启动失败");
    expect(alerts[0]).toContain("provider not configured");
    expect(alerts[1]).toContain("收件箱回复草拟模型调用重试中");
    expect(alerts[1]).toContain("429");
    expect(alerts[2]).toContain("收件箱回复草拟等待权限确认");
    expect(alerts[2]).toContain("shell: git status");
    expect(alerts[3]).toContain("收件箱回复草拟执行失败");
    expect(alerts[3]).toContain("Token expired");
    expect(alerts[4]).toContain("每日晚报生成被意外中断");
    expect(alerts[4]).toContain("shutdown");
  });

  it("alerts once when a background session exceeds watchdog timeout and clears timer on success", async () => {
    const { alerts, monitor } = makeHarness({ triage: 35 });

    monitor.trackSession({
      sessionId: "ses_ok",
      taskType: "triage",
      title: "[飞书分诊] Fast",
    });
    await monitor.handleEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_ok" },
    });

    monitor.trackSession({
      sessionId: "ses_stuck",
      taskType: "triage",
      title: "[飞书分诊] Slow",
    });
    await new Promise((r) => setTimeout(r, 70));

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("收件箱回复草拟执行超时未完成");
    expect(alerts[0]).toContain("ses_stuck");
  });

  it("removes per-session downloaded attachment directory when a background task finishes", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-res-cleanup-"));
    try {
      const runner = vi.fn<LarkCommandRunner>(async () => ({
        code: 0,
        stdout: '{"ok":true,"data":{}}',
        stderr: "",
        timedOut: false,
      }));
      const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
      const monitor = new BackgroundSessionMonitor(lark, { resourceRootDir: tmpRoot });
      monitors.push(monitor);

      const dirA = resolveSessionResourceDir("ses_done", tmpRoot);
      const dirB = resolveSessionResourceDir("ses_active", tmpRoot);
      fs.mkdirSync(path.join(dirA, "extracted"), { recursive: true });
      fs.writeFileSync(path.join(dirA, "om_1_file_1_logs.zip"), "zip");
      fs.writeFileSync(path.join(dirA, "extracted", "crash.log"), "err");
      fs.mkdirSync(dirB, { recursive: true });
      fs.writeFileSync(path.join(dirB, "keep.log"), "running");

      monitor.trackSession({ sessionId: "ses_done", taskType: "triage", title: "[飞书分诊] Log" });
      await monitor.handleEvent({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_done" },
      });

      expect(fs.existsSync(dirA)).toBe(false);
      expect(fs.existsSync(dirB)).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
