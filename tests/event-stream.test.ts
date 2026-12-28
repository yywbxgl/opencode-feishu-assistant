import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotMessageRouter } from "../src/core/bot-router.js";
import { CardActionRouter } from "../src/core/card-router.js";
import type { LarkCliClient } from "../src/core/lark-client.js";
import { AssistantStorage } from "../src/core/storage.js";

interface MockChildProcess extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  kill: ReturnType<typeof vi.fn>;
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
}

function createMockChildProcess(): MockChildProcess {
  const emitter = new EventEmitter() as MockChildProcess;
  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.exitCode = null;
  emitter.kill = vi.fn((signal?: NodeJS.Signals) => {
    if (emitter.exitCode === null) {
      emitter.exitCode = 0;
      emitter.emit("close", 0, signal ?? "SIGTERM");
    }
    return true;
  });
  emitter.emitClose = (code, signal = null) => {
    emitter.exitCode = code;
    emitter.stdout.end();
    emitter.stderr.end();
    emitter.emit("close", code, signal);
  };
  return emitter;
}

async function flushAsync(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe("Long-lived NDJSON Event Stream Consumers (CardActionRouter & BotMessageRouter)", () => {
  const stores: AssistantStorage[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const fn of cleanups.splice(0)) fn();
    for (const s of stores.splice(0)) s.close();
  });

  it("CardActionRouter consumes chunked NDJSON, skips noise, enforces owner/dedupe, and updates interactive card", async () => {
    const storage = new AssistantStorage(":memory:");
    stores.push(storage);

    const proc = createMockChildProcess();
    const updateInteractiveCard = vi.fn(async () => ({}));
    const notifyOwnerError = vi.fn(async () => true);
    const mockLark = {
      getSelfIdentity: vi.fn(async () => ({
        openId: "ou_owner",
        name: "Owner",
        botAvailable: true,
      })),
      spawnCardEventConsumer: vi.fn(() => proc as unknown as ChildProcessWithoutNullStreams),
      updateInteractiveCard,
      notifyOwnerError,
    } as unknown as LarkCliClient;

    const router = new CardActionRouter(storage, mockLark);
    cleanups.push(() => router.stop());

    const handledEvents: Array<{ eventId: string; draftId: unknown }> = [];
    router.registerAction("draft:send", async (event) => {
      handledEvents.push({ eventId: event.eventId, draftId: event.actionValue.draft_id });
      return {
        ok: true,
        action: "draft:send",
        updatedCard: { schema: "2.0", header: { title: { content: "已发送" } } },
      };
    });

    await router.start();
    expect(mockLark.getSelfIdentity).toHaveBeenCalledTimes(1);
    expect(mockLark.spawnCardEventConsumer).toHaveBeenCalledTimes(1);

    // Emit ready banner on stderr and mixed noise + chunked valid NDJSON on stdout
    proc.stderr.write("[event] ready event_key=card.action.trigger\n");
    proc.stdout.write("\n");
    proc.stdout.write("WARN non-json startup diagnostic line\n");
    proc.stdout.write("[1, 2, 3]\n");

    // Unauthorized operator should be blocked before reaching handler
    proc.stdout.write(
      `${JSON.stringify({
        event_id: "evt_stranger",
        operator_id: "ou_intruder",
        token: "tok_bad",
        action_value: JSON.stringify({ action: "draft:send", draft_id: "drf_bad" }),
      })}\n`,
    );

    // Valid event split across two stream chunks
    const validLine = JSON.stringify({
      event_id: "evt_stream_1",
      operator_id: "ou_owner",
      token: "tok_valid_1",
      action_value: JSON.stringify({ action: "draft:send", draft_id: "drf_100" }),
    });
    const splitAt = Math.floor(validLine.length / 2);
    proc.stdout.write(validLine.slice(0, splitAt));
    proc.stdout.write(`${validLine.slice(splitAt)}\n`);

    // Duplicate delivery of the exact same event_id must be ignored
    proc.stdout.write(`${validLine}\n`);

    await flushAsync();

    expect(handledEvents).toEqual([{ eventId: "evt_stream_1", draftId: "drf_100" }]);
    expect(updateInteractiveCard).toHaveBeenCalledTimes(1);
    expect(updateInteractiveCard).toHaveBeenCalledWith({
      token: "tok_valid_1",
      card: { schema: "2.0", header: { title: { content: "已发送" } } },
    });
    expect(notifyOwnerError).not.toHaveBeenCalled();

    router.stop();
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("CardActionRouter reconnects with exponential backoff, alerts owner on 3rd failure, and resets backoff on ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const storage = new AssistantStorage(":memory:");
    stores.push(storage);

    const spawned: MockChildProcess[] = [];
    const notifyOwnerError = vi.fn(async (_params: Record<string, unknown>) => true);
    const mockLark = {
      getSelfIdentity: vi.fn(async () => ({
        openId: "ou_owner",
        name: "Owner",
        botAvailable: true,
      })),
      spawnCardEventConsumer: vi.fn(() => {
        const proc = createMockChildProcess();
        spawned.push(proc);
        return proc as unknown as ChildProcessWithoutNullStreams;
      }),
      notifyOwnerError,
    } as unknown as LarkCliClient;

    const router = new CardActionRouter(storage, mockLark, { selfOpenId: "ou_owner" });
    cleanups.push(() => router.stop());

    await router.start();
    expect(spawned).toHaveLength(1);

    // 1st unexpected exit -> backoff 2s (1000 * 2^1)
    spawned[0]!.emitClose(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(spawned).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawned).toHaveLength(2);
    expect(notifyOwnerError).not.toHaveBeenCalled();

    // 2nd unexpected exit -> backoff 4s (1000 * 2^2)
    spawned[1]!.emitClose(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(spawned).toHaveLength(3);
    expect(notifyOwnerError).not.toHaveBeenCalled();

    // 3rd unexpected exit -> alerts owner immediately & schedules 8s backoff
    spawned[2]!.emitClose(1);
    await flushAsync();
    expect(notifyOwnerError).toHaveBeenCalledTimes(1);
    expect(notifyOwnerError.mock.calls[0]?.[0]).toMatchObject({
      scope: "飞书卡片回调长连接持续断开",
      dedupeKey: "card-router-disconnect",
    });

    await vi.advanceTimersByTimeAsync(8_000);
    expect(spawned).toHaveLength(4);

    // Ready banner resets reconnectAttempt back to 0 -> next disconnect uses 2s delay again
    spawned[3]!.stderr.write("[event] ready event_key=card.action.trigger\n");
    await flushAsync();

    spawned[3]!.emitClose(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(spawned).toHaveLength(5);

    // stop() cancels any pending reconnect timer
    spawned[4]!.emitClose(1);
    router.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(spawned).toHaveLength(5);
  });

  it("BotMessageRouter consumes NDJSON P2P stream, enforces owner-only & dedupe, and skips start when bot unavailable", async () => {
    const storage = new AssistantStorage(":memory:");
    stores.push(storage);

    // Case A: bot unavailable -> skip spawning cleanly
    const mockUnavailableLark = {
      getSelfIdentity: vi.fn(async () => ({
        openId: "ou_owner",
        name: "Owner",
        botAvailable: false,
      })),
      spawnBotMessageEventConsumer: vi.fn(),
    } as unknown as LarkCliClient;

    const skippedRouter = new BotMessageRouter(storage, mockUnavailableLark);
    await skippedRouter.start();
    expect(mockUnavailableLark.spawnBotMessageEventConsumer).not.toHaveBeenCalled();
    expect(skippedRouter.getStatus()).toEqual({
      running: false,
      unavailableReason: "bot_unavailable",
      reconnectAttempt: 0,
    });

    // Case B: bot available -> consume NDJSON stream with guardrails
    const proc = createMockChildProcess();
    const mockLark = {
      getSelfIdentity: vi.fn(async () => ({
        openId: "ou_owner",
        name: "Owner",
        botAvailable: true,
      })),
      spawnBotMessageEventConsumer: vi.fn(() => proc as unknown as ChildProcessWithoutNullStreams),
    } as unknown as LarkCliClient;

    const router = new BotMessageRouter(storage, mockLark);
    cleanups.push(() => router.stop());

    const received: Array<{ messageId: string; content: string; replyTo: string | null }> = [];
    router.setHandler((ev) => {
      received.push({ messageId: ev.messageId, content: ev.content, replyTo: ev.replyTo });
      return { ok: true };
    });

    await router.start();
    expect(router.getStatus().running).toBe(true);

    proc.stderr.write("[event] ready event_key=im.message.receive_v1\n");
    proc.stdout.write("not json\n");
    // Group message -> ignored
    proc.stdout.write(
      `${JSON.stringify({
        message_id: "om_grp",
        chat_id: "oc_grp",
        chat_type: "group",
        sender_type: "user",
        sender_id: "ou_owner",
        content: "状态",
      })}\n`,
    );
    // Stranger P2P -> blocked
    proc.stdout.write(
      `${JSON.stringify({
        message_id: "om_stranger",
        chat_id: "oc_p2p",
        chat_type: "p2p",
        sender_type: "user",
        sender_id: "ou_stranger",
        content: "导出记录",
      })}\n`,
    );
    // Valid owner P2P message with reply_to
    const ownerLine = JSON.stringify({
      event_id: "evt_bot_1",
      message_id: "om_owner_1",
      chat_id: "oc_bot_dm",
      chat_type: "p2p",
      sender_type: "user",
      sender_id: "ou_owner",
      content: "语气再简短一点",
      reply_to: "om_draft_card_1",
    });
    proc.stdout.write(`${ownerLine}\n`);
    // Duplicate delivery -> ignored
    proc.stdout.write(`${ownerLine}\n`);

    await flushAsync();

    expect(received).toEqual([
      { messageId: "om_owner_1", content: "语气再简短一点", replyTo: "om_draft_card_1" },
    ]);

    router.stop();
    expect(router.getStatus().running).toBe(false);
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("BotMessageRouter stops reconnecting on permission error (p2p_msg scope missing) and reconnects on transient exit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const storage = new AssistantStorage(":memory:");
    stores.push(storage);

    const spawned: MockChildProcess[] = [];
    const mockLark = {
      spawnBotMessageEventConsumer: vi.fn(() => {
        const proc = createMockChildProcess();
        spawned.push(proc);
        return proc as unknown as ChildProcessWithoutNullStreams;
      }),
    } as unknown as LarkCliClient;

    const router = new BotMessageRouter(storage, mockLark, { selfOpenId: "ou_owner" });
    cleanups.push(() => router.stop());

    await router.start();
    expect(spawned).toHaveLength(1);

    // Transient disconnect -> reconnects after 4s (2000 * 2^1)
    spawned[0]!.emitClose(1);
    expect(router.getStatus().reconnectAttempt).toBe(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(spawned).toHaveLength(2);

    // Permission error on stderr -> degrades gracefully without spinning reconnect loops
    spawned[1]!.stderr.write("error code 99991672: missing scope im:message.p2p_msg:readonly\n");
    await flushAsync();
    spawned[1]!.emitClose(1);

    const status = router.getStatus();
    expect(status.running).toBe(false);
    expect(status.unavailableReason).toContain("99991672");

    await vi.advanceTimersByTimeAsync(120_000);
    expect(spawned).toHaveLength(2);
  });

  it("handles spawn error events without crashing, keeps start() idempotent, and ignores benign p2p_msg debug stderr", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const storage = new AssistantStorage(":memory:");
    stores.push(storage);

    const cardProcs: MockChildProcess[] = [];
    const botProcs: MockChildProcess[] = [];
    const notifyOwnerError = vi.fn(async (_p: Record<string, unknown>) => true);

    const mockLark = {
      spawnCardEventConsumer: vi.fn(() => {
        const p = createMockChildProcess();
        cardProcs.push(p);
        return p as unknown as ChildProcessWithoutNullStreams;
      }),
      spawnBotMessageEventConsumer: vi.fn(() => {
        const p = createMockChildProcess();
        botProcs.push(p);
        return p as unknown as ChildProcessWithoutNullStreams;
      }),
      notifyOwnerError,
    } as unknown as LarkCliClient;

    const cardRouter = new CardActionRouter(storage, mockLark, { selfOpenId: "ou_owner" });
    const botRouter = new BotMessageRouter(storage, mockLark, { selfOpenId: "ou_owner" });
    cleanups.push(() => cardRouter.stop());
    cleanups.push(() => botRouter.stop());

    // Double start() MUST be idempotent (only 1 child spawned per router)
    await cardRouter.start();
    await cardRouter.start();
    expect(cardProcs).toHaveLength(1);
    expect(cardRouter.isRunning()).toBe(true);

    await botRouter.start();
    await botRouter.start();
    expect(botProcs).toHaveLength(1);

    // Subprocess 'error' event must NOT crash host process and alerts owner
    cardProcs[0]!.emit("error", new Error("spawn ENOENT"));
    botProcs[0]!.emit("error", new Error("spawn EACCES"));
    await flushAsync();
    expect(notifyOwnerError).toHaveBeenCalledTimes(2);

    // Benign diagnostic stderr containing "p2p_msg" MUST NOT permanently kill BotMessageRouter reconnects
    botProcs[0]!.stderr.write("debug: subscribed topic im:message.p2p_msg ok\n");
    await flushAsync();
    botProcs[0]!.emitClose(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(botProcs).toHaveLength(2);
    expect(botRouter.getStatus().unavailableReason).toBeNull();
  });
});
