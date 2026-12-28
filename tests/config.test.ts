import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore, createDefaultConfig } from "../src/index.js";

describe("Config schema & ConfigStore", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("provides sensible defaults: all four core modules enabled, open triage permissions & unified timezone", () => {
    const cfg = createDefaultConfig();
    expect(cfg.timezone).toBe("Asia/Shanghai");
    expect(cfg.modules.inbox.enabled).toBe(true);
    expect(cfg.modules.archive.enabled).toBe(true);
    expect(cfg.modules.archive.retentionDays).toBe(180);
    expect(cfg.modules.archive.maxDbSizeMb).toBe(400);
    expect(cfg.modules.dailyDigest.enabled).toBe(true);
    expect(cfg.modules.dailyDigest.projectBrief.enabled).toBe(true);
    expect(cfg.modules.dailyDigest.personalRecap.enabled).toBe(true);
    expect(cfg.modules.styleReview.enabled).toBe(true);
    expect(cfg.modules.botChat.enabled).toBe(true);
    expect(cfg.security.permissions.mode).toBe("open");
    expect(cfg.runtime.mobilePush).toBe(true);
  });

  it("persists and updates config atomically in custom homeDir without storing styleProfile", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-cfg-"));
    tempDirs.push(dir);

    const store = new ConfigStore(dir);
    expect(store.exists()).toBe(false);

    const updated = store.update((cfg) => {
      cfg.modules.archive.enabled = false;
      cfg.security.permissions.mode = "readonly";
      cfg.runtime.fastModel = "test-provider/fast-model";
    });

    expect(store.exists()).toBe(true);
    expect("styleProfile" in updated).toBe(false);
    expect(updated.runtime.fastModel).toBe("test-provider/fast-model");

    const rawJson = JSON.parse(fs.readFileSync(store.paths.configPath, "utf8")) as Record<string, unknown>;
    expect(rawJson.styleProfile).toBeUndefined();

    const reloaded = store.load();
    expect(reloaded.modules.archive.enabled).toBe(false);
    expect(reloaded.security.permissions.mode).toBe("readonly");
    expect(reloaded.runtime.fastModel).toBe("test-provider/fast-model");
  });
});
