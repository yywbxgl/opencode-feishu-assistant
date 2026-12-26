import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { LarkCliClient, type LarkCommandRunner } from "../src/core/lark-client.js";
import { AssistantStorage } from "../src/core/storage.js";
import { ArchiveService, parseFeedTagMeta } from "../src/modules/archive/service.js";

describe("Feishu Feed Tags auto-discovery for watched chats", () => {
  const tempDirs: string[] = [];
  const stores: AssistantStorage[] = [];

  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("parses tag tier prefixes and applies explicit tagRules overrides", () => {
    const baseCfg = {
      enabled: true,
      defaultTier: "P1" as const,
      includeTags: [],
      excludeTags: [],
      tagRules: {
        "北汽 QLS SIP": { project: "QLS", tier: "P0" as const, enabled: true, includeBots: false },
      },
      includeShortcuts: false,
    };

    expect(parseFeedTagMeta("P0-核心诊断", baseCfg)).toMatchObject({
      project: "核心诊断",
      tier: "P0",
    });
    expect(parseFeedTagMeta("[P0] Alpha", baseCfg)).toMatchObject({
      project: "Alpha",
      tier: "P0",
    });
    expect(parseFeedTagMeta("北汽 QLS SIP", baseCfg)).toMatchObject({
      project: "QLS",
      tier: "P0",
    });
    expect(parseFeedTagMeta("HNS BMC", baseCfg)).toMatchObject({
      project: "HNS BMC",
      tier: "P1",
    });
  });

  it("resolves effective watched chats from Feed Tags, excludes ignored tags, and honors manual overrides", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-tags-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    cfgStore.update((cfg) => {
      cfg.modules.archive.enabled = true;
      cfg.modules.archive.feedTags.enabled = true;
      cfg.modules.archive.feedTags.excludeTags = ["闲聊"];
      cfg.modules.archive.feedTags.tagRules = {
        "HNS BMC": { project: "HNS", tier: "P0", enabled: true, includeBots: false },
      };
      // Manual override mutes oc_muted even though it is inside the Feishu tag
      cfg.modules.archive.watchedChats = [
        {
          chatId: "oc_muted",
          name: "Muted Chat",
          tier: "P2",
          project: "HNS",
          keywords: [],
          enabled: true,
          includeBots: false,
          note: "manually muted",
        },
      ];
    });

    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      if (args.includes("+feed-group-list")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              groups: [
                { group_id: "ofg_hns", name: "HNS BMC", type: "normal" },
                { group_id: "ofg_fun", name: "闲聊", type: "normal" },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+feed-group-list-item")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                { chat_name: "HNS 交付群", feed_id: "oc_hns_1", feed_type: "chat", update_time: "1700000000000" },
                { chat_name: "Muted Chat", feed_id: "oc_muted", feed_type: "chat", update_time: "1700000000000" },
                { chat_name: "Not A Chat", feed_id: "doc_123", feed_type: "doc", update_time: "1700000000000" },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const service = new ArchiveService(storage, lark, cfgStore);

    const { chats, discoveredFromTags } = await service.resolveEffectiveWatchedChats();
    expect(discoveredFromTags).toBe(2); // doc_123 ignored, 闲聊 tag excluded
    expect(chats.find((c) => c.chatId === "oc_hns_1")).toMatchObject({
      project: "HNS",
      tier: "P0",
    });
    expect(chats.find((c) => c.chatId === "oc_muted")?.tier).toBe("P2"); // manual override won
  });
});
