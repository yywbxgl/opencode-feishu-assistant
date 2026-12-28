import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { Plugin } from "@opencode/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import plugin, {
  acquireSharedRuntime,
  AssistantStorage,
  ConfigStore,
  FEISHU_ASSISTANT_AGENT,
  LarkCliClient,
} from "../src/index.js";

interface CapturedTool {
  name: string;
  input: z.ZodTypeAny;
  execute: (input: Record<string, unknown>, toolCtx: { sessionID: string }) => Promise<{ content: string }>;
}

interface MockStreamProcess {
  child: ChildProcessWithoutNullStreams;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
}

function createSilentMockProcess(): MockStreamProcess {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.kill = vi.fn(() => {
    if (proc.exitCode === null) {
      proc.exitCode = 0;
      proc.emit("close", 0, "SIGTERM");
    }
    return true;
  });
  return {
    child: proc as unknown as ChildProcessWithoutNullStreams,
    stdout: proc.stdout,
    stderr: proc.stderr,
    kill: proc.kill,
  };
}

function createMockHostContext(homeDir: string, directory = "/mock/project") {
  const agents = new Map<string, Record<string, unknown>>();
  const tools = new Map<string, CapturedTool>();
  const commands = new Map<string, Record<string, unknown>>();
  const subscribedEvents: string[] = [];

  const ctx = {
    options: { homeDir },
    location: { directory },
    agent: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({
          update: (name: string, updater: (agent: Record<string, unknown>) => void) => {
            const draft: Record<string, unknown> = agents.get(name) ?? { name };
            updater(draft);
            agents.set(name, draft);
          },
        });
      },
    },
    tool: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({
          namespace: () => {},
          add: (tool: CapturedTool) => tools.set(tool.name, tool),
        });
      },
    },
    command: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({
          add: (cmd: { name: string }) => commands.set(cmd.name, cmd),
        });
      },
    },
    session: {
      create: vi.fn(async () => ({ id: "ses_plugin_l2_1" })),
      prompt: vi.fn(async () => ({})),
    },
    experimental: {
      generate: {
        text: vi.fn(async () => ({ text: "{}" })),
      },
    },
    event: {
      subscribe: (params: { types?: string[]; signal?: AbortSignal }) => {
        if (Array.isArray(params?.types)) {
          subscribedEvents.push(...params.types);
        }
        return (async function* () {
          // Empty finite stream for offline lifecycle test
        })();
      },
    },
  } as unknown as Plugin.Context;

  return { ctx, agents, tools, commands, subscribedEvents };
}

async function waitForCondition(check: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Plugin Top-Level Entrypoint & Lifecycle (src/index.ts)", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    vi.restoreAllMocks();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("wires agents, tools, commands, session monitor, CardActionRouter, and BotMessageRouter end-to-end", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-plugin-e2e-"));
    tempDirs.push(homeDir);

    // Ensure offline isolation: never touch any real host lark-cli binary
    new ConfigStore(homeDir).update((cfg) => {
      cfg.lark.cliPath = "/nonexistent/offline-lark-cli";
      cfg.runtime.autoStart = true;
    });

    const cardProc = createSilentMockProcess();
    const botProc = createSilentMockProcess();
    const botReplies: string[] = [];
    const sentUserReplies: Array<{ messageId: string; text: string }> = [];

    vi.spyOn(LarkCliClient.prototype, "getSelfIdentity").mockResolvedValue({
      openId: "ou_owner",
      userName: "Owner",
      appId: "cli_offline",
      botAvailable: true,
    });
    vi.spyOn(LarkCliClient.prototype, "spawnCardEventConsumer").mockReturnValue(cardProc.child);
    vi.spyOn(LarkCliClient.prototype, "spawnBotMessageEventConsumer").mockReturnValue(botProc.child);
    vi.spyOn(LarkCliClient.prototype, "isExternalChat").mockResolvedValue(false);
    vi.spyOn(LarkCliClient.prototype, "sendCardAsBot").mockResolvedValue({
      message_id: "om_card_pushed_1",
    });
    vi.spyOn(LarkCliClient.prototype, "sendTextAsBot").mockImplementation(async ({ text }) => {
      botReplies.push(text);
      return { message_id: `om_bot_reply_${botReplies.length}` };
    });
    vi.spyOn(LarkCliClient.prototype, "listChatMessages").mockResolvedValue([]);
    vi.spyOn(LarkCliClient.prototype, "replyAsUser").mockImplementation(async ({ messageId, text }) => {
      sentUserReplies.push({ messageId, text });
      return { message_id: "om_user_sent_1" };
    });
    vi.spyOn(LarkCliClient.prototype, "updateInteractiveCard").mockResolvedValue({});

    expect(plugin.id).toBe("opencode-feishu-assistant");

    const { ctx, agents, tools, commands, subscribedEvents } = createMockHostContext(homeDir);
    const dispose = await plugin.setup(ctx);
    expect(typeof dispose).toBe("function");
    cleanups.push(() => {
      if (typeof dispose === "function") dispose();
    });

    // 1. Verify OpenCode registrations
    expect(agents.has(FEISHU_ASSISTANT_AGENT)).toBe(true);
    expect(tools.size).toBe(17);
    expect(commands.size).toBe(5);
    expect(subscribedEvents).toContain("session.execution.failed");

    // 2. Wait for background Leader startup (scheduler + cardRouter + botRouter)
    const statusTool = tools.get("get_status")!;
    await waitForCondition(() => {
      const { runtime, release } = acquireSharedRuntime(homeDir);
      const ready = runtime.isLeader() && runtime.botRouter.getStatus().running;
      release();
      return ready;
    });

    const statusPayload = JSON.parse(
      (await statusTool.execute({}, { sessionID: "ses_status" })).content,
    ) as Record<string, unknown>;
    expect(statusPayload.leader).toBe(true);
    expect((statusPayload.runtime as { statelessReady: boolean }).statelessReady).toBe(true);
    expect((statusPayload.jobs as unknown[]).length).toBe(4);

    // 3. Tool -> SQLite -> CardActionRouter stream -> User Reply closed loop
    const createDraftTool = tools.get("create_draft")!;
    const created = JSON.parse(
      (
        await createDraftTool.execute(
          createDraftTool.input.parse({
            message_id: "om_incoming_9",
            chat_id: "oc_bob",
            chat_type: "p2p",
            chat_name: "Bob",
            sender_name: "Bob",
            original_content: "测试环境今天能好吗？",
            analysis: "询问测试环境进度",
            reply_text: "下午 4 点前可以就绪。",
          }) as Record<string, unknown>,
          { sessionID: "ses_triage_9" },
        )
      ).content,
    ) as { ok: boolean; draftId: string };
    expect(created.ok).toBe(true);

    // Feed real card.action.trigger NDJSON into the running CardActionRouter stream!
    cardProc.stdout.write(
      `${JSON.stringify({
        event_id: "evt_plugin_approve_1",
        operator_id: "ou_owner",
        token: "tok_plugin_1",
        action_name: `send__${created.draftId}`,
        action_value: JSON.stringify({ action: "draft:send", draft_id: created.draftId }),
        form_value: JSON.stringify({ reply_text: "下午 3 点半前就能就绪。" }),
      })}\n`,
    );

    await waitForCondition(() => sentUserReplies.length === 1);
    expect(sentUserReplies[0]).toEqual({
      messageId: "om_incoming_9",
      text: "下午 3 点半前就能就绪。",
    });

    const listDraftsTool = tools.get("list_drafts")!;
    const sentList = JSON.parse(
      (await listDraftsTool.execute({ status: "sent" }, { sessionID: "ses_check" })).content,
    ) as { drafts: Array<{ draftId: string; replyText: string }> };
    expect(sentList.drafts).toHaveLength(1);
    expect(sentList.drafts[0]?.draftId).toBe(created.draftId);
    expect(sentList.drafts[0]?.replyText).toBe("下午 3 点半前就能就绪。");

    // 4. BotMessageRouter stream -> BotChatService status command closed loop
    botProc.stdout.write(
      `${JSON.stringify({
        event_id: "evt_bot_status_1",
        message_id: "om_bot_in_1",
        chat_id: "oc_bot_dm",
        chat_type: "p2p",
        sender_type: "user",
        sender_id: "ou_owner",
        content: "状态",
      })}\n`,
    );

    await waitForCondition(() => botReplies.some((t) => t.includes("Leader（后台运行中）")));
    expect(botReplies.at(-1)).toContain("待审草稿 0 条");

    // 5. Dispose cleans up listeners and releases leader lease
    if (typeof dispose === "function") dispose();
    cleanups.pop();
    expect(cardProc.kill).toHaveBeenCalledWith("SIGTERM");
    expect(botProc.kill).toHaveBeenCalledWith("SIGTERM");

    const verifyStorage = new AssistantStorage(new ConfigStore(homeDir).paths.dbPath);
    // Lease was released cleanly so another owner can acquire immediately
    expect(verifyStorage.acquireOrRenewLease("feishu-assistant-leader", "other_owner", 30_000)).toBe(true);
    verifyStorage.close();
  });

  it("shares runtime across multiple locations and runs in Follower mode when another process holds the leader lease", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-plugin-follower-"));
    tempDirs.push(homeDir);

    const cfgStore = new ConfigStore(homeDir);
    cfgStore.update((cfg) => {
      cfg.lark.cliPath = "/nonexistent/offline-lark-cli";
      cfg.runtime.autoStart = false;
    });

    // Simulate another live process holding the leader lease in SQLite
    const externalStorage = new AssistantStorage(cfgStore.paths.dbPath);
    cleanups.push(() => externalStorage.close());
    const otherOwner = `inst_${process.pid}_external`;
    expect(externalStorage.acquireOrRenewLease("feishu-assistant-leader", otherOwner, 30_000)).toBe(
      true,
    );

    const hostA = createMockHostContext(homeDir, "/mock/repo-a");
    const hostB = createMockHostContext(homeDir, "/mock/repo-b");

    const disposeA = await plugin.setup(hostA.ctx);
    const disposeB = await plugin.setup(hostB.ctx);
    cleanups.push(() => {
      if (typeof disposeB === "function") disposeB();
      if (typeof disposeA === "function") disposeA();
    });

    const handle = acquireSharedRuntime(homeDir);
    const promotedWhileHeld = await handle.runtime.startBackgroundIfLeader();
    expect(promotedWhileHeld).toBe(false);
    expect(handle.runtime.isLeader()).toBe(false);

    // Releasing first location keeps shared runtime alive
    if (typeof disposeA === "function") disposeA();

    // Once external leader releases its lease, standby runtime can promote to Leader
    externalStorage.releaseLease("feishu-assistant-leader", otherOwner);
    vi.spyOn(LarkCliClient.prototype, "getSelfIdentity").mockResolvedValue({
      openId: "ou_owner",
      userName: "Owner",
      appId: "cli_offline",
      botAvailable: false,
    });
    vi.spyOn(LarkCliClient.prototype, "spawnCardEventConsumer").mockReturnValue(
      createSilentMockProcess().child,
    );

    const promotedAfterRelease = await handle.runtime.startBackgroundIfLeader();
    expect(promotedAfterRelease).toBe(true);
    expect(handle.runtime.isLeader()).toBe(true);

    // Release our probe handle and the last location -> runtime stops cleanly
    handle.release();
    if (typeof disposeB === "function") disposeB();
    cleanups.pop();
  });
});
