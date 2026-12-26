import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
});
