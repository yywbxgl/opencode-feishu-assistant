import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { LarkCliClient, type LarkCommandRunner } from "../src/core/lark-client.js";
import { AssistantStorage } from "../src/core/storage.js";
import { isBotSender, isNoiseMessage } from "../src/modules/archive/filters.js";
import { ArchiveService } from "../src/modules/archive/service.js";

describe("Archive module (filters & sync)", () => {
  const tempDirs: string[] = [];
  const stores: AssistantStorage[] = [];

  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("identifies bots and low-signal noise accurately", () => {
    expect(isBotSender({ sender_type: "app", id: "cli_abc" })).toBe(true);
    expect(isBotSender({ sender_type: "user", is_agent: true })).toBe(true);
    expect(isBotSender({ sender_type: "user", id: "ou_123" })).toBe(false);

    expect(isNoiseMessage("好的，收到！")).toBe(true);
    expect(isNoiseMessage("@张三 👍")).toBe(true);
    expect(isNoiseMessage("[图片]")).toBe(true);
    expect(isNoiseMessage("[Image: img_v3_001]", "image")).toBe(false);
    expect(isNoiseMessage("DoIP 诊断报 0x31 负响应，麻烦看下 Gerrit #4821")).toBe(false);
  });

  it("syncs watched chats from Feishu tags, skips excluded chats & bots, tags noise, and supports search", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-arch-"));
    tempDirs.push(dir);

    const cfgStore = new ConfigStore(dir);
    cfgStore.update((cfg) => {
      cfg.modules.archive.enabled = true;
      cfg.modules.archive.excludeChatIds = ["oc_ignored"];
      cfg.modules.archive.feedTags.enabled = true;
      cfg.modules.archive.feedTags.tagRules = {
        "Alpha Tag": { project: "ALPHA", enabled: true, includeBots: false },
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
              groups: [{ group_id: "ofg_alpha", name: "Alpha Tag", type: "normal" }],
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
                { chat_name: "Core Project", feed_id: "oc_core", feed_type: "chat", update_time: "1700000000000" },
                { chat_name: "Ignored Group", feed_id: "oc_ignored", feed_type: "chat", update_time: "1700000000000" },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            messages: [
              {
                message_id: "om_bot",
                sender: { id: "cli_bot", name: "Bot", sender_type: "app" },
                msg_type: "text",
                create_time: "2026-12-26T01:00:00Z",
                content: "CI passed",
              },
              {
                message_id: "om_ack",
                sender: { id: "ou_1", name: "Alice", sender_type: "user" },
                msg_type: "text",
                create_time: "2026-12-26T02:00:00Z",
                content: "收到，谢谢",
              },
              {
                message_id: "om_log_file",
                sender: { id: "ou_1", name: "Alice", sender_type: "user" },
                msg_type: "file",
                create_time: "2026-12-26T02:30:00Z",
                content: '<file key="file_v3_abc" name="crash.log"/>',
              },
              {
                message_id: "om_real",
                sender: { id: "ou_2", name: "Bob", sender_type: "user" },
                msg_type: "text",
                reply_to: "om_log_file",
                create_time: "2026-12-26T03:00:00Z",
                content: "ALPHA 基线已切到 v3.1，联调日志见引用附件",
              },
            ],
          },
        }),
        stderr: "",
        timedOut: false,
      };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const service = new ArchiveService(storage, lark, cfgStore);

    const res = await service.syncWatchedChats({ pruneExpired: false });
    expect(res.ok).toBe(true);
    expect(res.syncedChats).toBe(1); // oc_ignored skipped
    expect(res.totalInserted).toBe(3); // bot skipped, ack + file + real archived

    // Default search excludes noise and preserves replyTo chain
    const hits = service.searchProjectChat({ project: "ALPHA", query: "联调日志" });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.messageId).toBe("om_real");
    expect(hits[0]?.replyTo).toBe("om_log_file");

    const refs = service.getArchiveMessagesByIds([hits[0]!.replyTo!]);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.msgType).toBe("file");
    expect(refs[0]?.content).toContain("crash.log");

    // Cursor updated
    const cursors = storage.listChatSyncCursors();
    expect(cursors[0]?.lastMessageTime).toBe("2026-12-26T03:00:00Z");
  });
});
