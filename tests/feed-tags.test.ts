import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { LarkCliClient, type LarkCommandRunner } from "../src/core/lark-client.js";
import { AssistantStorage } from "../src/core/storage.js";
import { ArchiveService, parseFeedTagMeta } from "../src/modules/archive/service.js";

describe("Feishu Feed Tags & shortcuts auto-discovery for watched chats", () => {
  const tempDirs: string[] = [];
  const stores: AssistantStorage[] = [];

  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("resolves tag metadata from tag name and optional explicit tagRules", () => {
    const baseCfg = {
      enabled: true,
      includeTags: [],
      excludeTags: [],
      tagRules: {
        "Project Alpha Tag": { project: "ALPHA", enabled: true, includeBots: true },
        "Paused Project": { enabled: false, includeBots: false },
      },
      includeShortcuts: false,
    };

    expect(parseFeedTagMeta("Project Alpha Tag", baseCfg)).toEqual({
      project: "ALPHA",
      enabled: true,
      includeBots: true,
    });
    expect(parseFeedTagMeta("Paused Project", baseCfg)).toEqual({
      project: "Paused Project",
      enabled: false,
      includeBots: false,
    });
    expect(parseFeedTagMeta("Beta Team", baseCfg)).toEqual({
      project: "Beta Team",
      enabled: true,
      includeBots: false,
    });
  });

  it("discovers groups from Feed Tags and optional shortcuts while honoring excludeTags and excludeChatIds", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-tags-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    cfgStore.update((cfg) => {
      cfg.modules.archive.enabled = true;
      cfg.modules.archive.excludeChatIds = ["oc_muted", "oc_pin_muted"];
      cfg.modules.archive.feedTags.enabled = true;
      cfg.modules.archive.feedTags.excludeTags = ["Casual"];
      cfg.modules.archive.feedTags.includeShortcuts = true;
      cfg.modules.archive.feedTags.tagRules = {
        "Project Alpha": { project: "ALPHA", enabled: true, includeBots: false },
      };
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
                { group_id: "ofg_alpha", name: "Project Alpha", type: "normal" },
                { group_id: "ofg_casual", name: "Casual", type: "normal" },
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
                { chat_name: "Alpha Core", feed_id: "oc_alpha_1", feed_type: "chat", update_time: "1700000000000" },
                { chat_name: "Muted Chat", feed_id: "oc_muted", feed_type: "chat", update_time: "1700000000000" },
                { chat_name: "Not A Chat", feed_id: "doc_123", feed_type: "doc", update_time: "1700000000000" },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+feed-shortcut-list")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              shortcuts: [
                { feed_id: "oc_alpha_1", detail: { name: "Alpha Core", chat_mode: "group" } },
                { feed_id: "oc_pin_only", detail: { name: "Pinned War Room", chat_mode: "group" } },
                { feed_id: "oc_pin_muted", detail: { name: "Pinned Muted", chat_mode: "group" } },
                { feed_id: "oc_p2p", detail: { name: "Direct User", chat_mode: "p2p" } },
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
    expect(discoveredFromTags).toBe(2); // oc_alpha_1 + oc_pin_only; doc_123, Casual, p2p, and excludeChatIds skipped
    expect(chats).toEqual([
      {
        chatId: "oc_alpha_1",
        name: "Alpha Core",
        project: "ALPHA",
        includeBots: false,
        source: "feed_tag",
        tagName: "Project Alpha",
      },
      {
        chatId: "oc_pin_only",
        name: "Pinned War Room",
        project: "PINNED",
        includeBots: false,
        source: "feed_shortcut",
      },
    ]);

    const overview = await service.listFeedTagGroups();
    expect(overview).toHaveLength(2);
    expect(overview.find((t) => t.tagName === "Project Alpha")).toMatchObject({
      resolvedProject: "ALPHA",
      enabled: true,
      excluded: false,
    });
    expect(overview.find((t) => t.tagName === "Casual")).toMatchObject({
      excluded: true,
    });
  });
});
