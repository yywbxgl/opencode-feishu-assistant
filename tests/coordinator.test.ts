import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CognitiveRuntime } from "../src/core/cognition.js";
import { acquireSharedRuntime } from "../src/core/coordinator.js";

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
});
