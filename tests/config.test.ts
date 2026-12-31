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

  it("provides sensible defaults: all four core modules enabled & unified timezone", () => {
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
    expect(cfg.codebases).toEqual([]);
    expect(cfg.runtime.mobilePush).toBe(true);
    expect("security" in cfg).toBe(false);
    expect("knowledgeSources" in cfg).toBe(false);
    expect("defaultProfile" in cfg.lark).toBe(false);
    expect("model" in cfg.runtime).toBe(false);
    expect("fastModel" in cfg.runtime).toBe(false);
  });

  it("persists and updates config atomically in custom homeDir without storing styleProfile or removed fields", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-cfg-"));
    tempDirs.push(dir);

    const store = new ConfigStore(dir);
    expect(store.exists()).toBe(false);

    const updated = store.update((cfg) => {
      cfg.modules.archive.enabled = false;
      cfg.runtime.sessionDirectory = "~/assistant-home";
    });

    expect(store.exists()).toBe(true);
    expect("styleProfile" in updated).toBe(false);
    expect("security" in updated).toBe(false);
    expect(updated.runtime.sessionDirectory).toBe("~/assistant-home");

    const rawJson = JSON.parse(fs.readFileSync(store.paths.configPath, "utf8")) as Record<string, unknown>;
    expect(rawJson.styleProfile).toBeUndefined();
    expect(rawJson.security).toBeUndefined();

    const reloaded = store.load();
    expect(reloaded.modules.archive.enabled).toBe(false);
    expect(reloaded.runtime.sessionDirectory).toBe("~/assistant-home");
  });
});
