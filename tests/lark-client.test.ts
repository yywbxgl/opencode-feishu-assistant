import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { LarkCliClient, LarkCliError, type LarkCommandRunner } from "../src/core/lark-client.js";

describe("LarkCliClient", () => {
  it("parses JSON even with non-JSON prefix lines and caches self identity", async () => {
    const runner = vi.fn<LarkCommandRunner>().mockResolvedValue({
      code: 0,
      stdout:
        'info: warming cache\n{"ok":true,"appId":"cli_123","identities":{"user":{"available":true,"openId":"ou_me","userName":"Me"},"bot":{"available":true}}}',
      stderr: "",
      timedOut: false,
    });

    const client = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const id1 = await client.getSelfIdentity();
    const id2 = await client.getSelfIdentity();

    expect(id1).toEqual({
      openId: "ou_me",
      userName: "Me",
      botAvailable: true,
      appId: "cli_123",
    });
    expect(id2).toEqual(id1);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("retries once on transient timeout and succeeds on second attempt", async () => {
    const runner = vi
      .fn<LarkCommandRunner>()
      .mockResolvedValueOnce({ code: null, stdout: "", stderr: "", timedOut: true })
      .mockResolvedValueOnce({
        code: 0,
        stdout: '{"ok":true,"data":{"messages":[{"message_id":"om_1"}]}}',
        stderr: "",
        timedOut: false,
      });

    const client = new LarkCliClient(
      { cliPath: "/bin/echo" },
      { runner, retryTransientTimeouts: true },
    );
    const msgs = await client.searchMessages({ chatType: "p2p", pageSize: 10 });
    expect(msgs).toHaveLength(1);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("throws LarkCliError on non-zero exit with structured error hint", async () => {
    const runner = vi.fn<LarkCommandRunner>().mockResolvedValue({
      code: 1,
      stdout: '{"ok":false,"error":{"type":"auth","message":"token expired","hint":"run auth login"}}',
      stderr: "",
      timedOut: false,
    });

    const client = new LarkCliClient(
      { cliPath: "/bin/echo" },
      { runner, retryTransientTimeouts: false },
    );
    await expect(client.runJson(["auth", "status"])).rejects.toThrow(LarkCliError);
    await expect(client.runJson(["auth", "status"])).rejects.toThrow(/token expired.*run auth login/);
  });

  it("parses JSON error from stderr and retries transient rate limit (code 9499)", async () => {
    const rateLimitStderr = JSON.stringify({
      ok: false,
      identity: "user",
      error: { type: "api", code: 9499, message: "too many request" },
    });
    const runner = vi
      .fn<LarkCommandRunner>()
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: rateLimitStderr, timedOut: false })
      .mockResolvedValueOnce({
        code: 0,
        stdout: '{"ok":true,"data":{"messages":[{"message_id":"om_ok"}]}}',
        stderr: "",
        timedOut: false,
      });

    const client = new LarkCliClient(
      { cliPath: "/bin/echo" },
      { runner, rateLimitBackoffMs: 0, retryTransientTimeouts: true },
    );
    const msgs = await client.searchMessages({ query: "", pageSize: 50 });
    expect(msgs).toHaveLength(1);
    expect(runner).toHaveBeenCalledTimes(2);

    // When retries are disabled, stderr JSON is formatted cleanly instead of raw JSON dump
    const failRunner = vi.fn<LarkCommandRunner>().mockResolvedValue({
      code: 1,
      stdout: "",
      stderr: rateLimitStderr,
      timedOut: false,
    });
    const noRetryClient = new LarkCliClient(
      { cliPath: "/bin/echo" },
      { runner: failRunner, rateLimitBackoffMs: 0, retryTransientTimeouts: false },
    );
    await expect(noRetryClient.runJson(["im", "+messages-search"])).rejects.toThrow(
      /lark-cli failed: api\(9499\): too many request$/,
    );
  });

  it("filters out p2p chats when reading feed shortcuts and reads feed_card_id", async () => {
    const runner = vi.fn<LarkCommandRunner>().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        data: {
          shortcuts: [
            { feed_card_id: "oc_p2p", detail: { chat_mode: "p2p", name: "" } },
            { feed_card_id: "oc_grp", detail: { chat_mode: "group", name: "Project Group" } },
          ],
        },
      }),
      stderr: "",
      timedOut: false,
    });
    const client = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const shortcuts = await client.listFeedShortcuts();
    expect(shortcuts).toEqual([{ chatId: "oc_grp", chatName: "Project Group" }]);
  });

  it("sends a plain-text fallback alert to owner when sendCardAsBot fails and respects alert cooldown", async () => {
    const sentTexts: string[] = [];
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args, opts) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_1",
            identities: { user: { available: true, openId: "ou_me", userName: "Me" }, bot: { available: true } },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("interactive")) {
        return {
          code: 1,
          stdout: '{"ok":false,"error":{"type":"api","message":"ErrCode 200621 invalid card json"}}',
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("--text")) {
        sentTexts.push(opts.stdinText ?? "");
        return { code: 0, stdout: '{"ok":true,"data":{"message_id":"om_err_text"}}', stderr: "", timedOut: false };
      }
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });

    const client = new LarkCliClient({ cliPath: "/bin/echo" }, { runner, retryTransientTimeouts: false });
    const sampleCard = { schema: "2.0", header: { title: { content: "测试卡片" } } };

    await expect(client.sendCardAsBot({ userId: "ou_me", card: sampleCard })).rejects.toThrow(/200621/);
    // Second identical failure within cooldown should not spam another alert
    await expect(client.sendCardAsBot({ userId: "ou_me", card: sampleCard })).rejects.toThrow(/200621/);

    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toContain("飞书卡片发送失败");
    expect(sentTexts[0]).toContain("测试卡片");
    expect(sentTexts[0]).toContain("200621");
  });

  it("downloads message attachments via argv into a safe sanitized path", async () => {
    const observedArgs: string[][] = [];
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      observedArgs.push(args);
      const outIdx = args.indexOf("--output");
      const output = outIdx >= 0 ? args[outIdx + 1] : "";
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          data: { saved_path: output, size_bytes: 4096 },
        }),
        stderr: "",
        timedOut: false,
      };
    });

    const client = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const res = await client.downloadMessageResource({
      messageId: "om_attach_1",
      fileKey: "file_v3_xyz",
      type: "file",
      filename: "../../evil/path/crash.log",
      sessionId: "ses_dl_unit",
    });

    try {
      expect(res.sizeBytes).toBe(4096);
      expect(res.workspaceDir.endsWith("ses_dl_unit")).toBe(true);
      expect(res.savedPath).not.toContain("..");
      expect(res.savedPath.endsWith("om_attach_1_file_v3_xyz_crash.log")).toBe(true);
      expect(observedArgs[0]).toContain("+messages-resources-download");
      expect(observedArgs[0]).toContain("--message-id");
      expect(observedArgs[0]).toContain("om_attach_1");
      expect(observedArgs[0]).toContain("--file-key");
      expect(observedArgs[0]).toContain("file_v3_xyz");
      expect(observedArgs[0]).toContain("--type");
      expect(observedArgs[0]).toContain("file");
    } finally {
      fs.rmSync(res.workspaceDir, { recursive: true, force: true });
    }
  });

  it("formats numeric epoch strings in toLarkIso and invokes lark-cli with single-account default args", async () => {
    const { toLarkIso } = await import("../src/core/lark-client.js");
    expect(toLarkIso("1735200000000")).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(toLarkIso("1735200000")).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);

    const observedArgs: string[][] = [];
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      observedArgs.push(args);
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });
    const client = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    await client.runJson(["auth", "status"]);
    expect(observedArgs[0]).toEqual(["auth", "status"]);
  });

  it("fails closed when an explicit cliPath does not exist instead of falling back to host PATH", async () => {
    const { resolveLarkCliPath } = await import("../src/core/lark-client.js");
    expect(() => resolveLarkCliPath("/nonexistent/explicit-lark-cli")).toThrow(LarkCliError);
    expect(() => resolveLarkCliPath("/nonexistent/explicit-lark-cli")).toThrow(
      /Configured `lark\.cliPath` could not be located/,
    );
    expect(resolveLarkCliPath(process.execPath)).toBe(process.execPath);
  });

  it("lists/cancels Feishu flags and caches chat info via getChatInfo", async () => {
    const observedArgs: string[][] = [];
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      observedArgs.push(args);
      if (args.includes("+flag-list")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              flag_items: [
                {
                  item_id: "om_flag_1",
                  item_type: "default",
                  flag_type: "message",
                  create_time: "1735200001000",
                  update_time: "1735200002000",
                },
              ],
              delete_flag_items: [
                {
                  item_id: "oc_old_chat",
                  item_type: "1",
                  flag_type: "1",
                  create_time: "1735100000000",
                  update_time: "1735100001000",
                },
              ],
              has_more: false,
              page_token: "tok_tail_88",
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+flag-cancel")) {
        return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
      }
      if (args.includes("chats") && args.includes("get")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { chat_mode: "group", name: "Platform Group", external: true },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });

    const client = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const flags = await client.listFlags({ pageToken: "tok_prev", pageAll: true, pageLimit: 20 });
    expect(flags.hasMore).toBe(false);
    expect(flags.pageToken).toBe("tok_tail_88");
    expect(flags.flagItems).toEqual([
      {
        itemId: "om_flag_1",
        itemType: "default",
        flagType: "message",
        createTimeMs: 1735200001000,
        updateTimeMs: 1735200002000,
      },
    ]);
    expect(flags.deleteFlagItems).toHaveLength(1);
    expect(observedArgs[0]).toContain("--page-token");
    expect(observedArgs[0]).toContain("tok_prev");
    expect(observedArgs[0]).toContain("--enrich-feed-thread=false");

    await client.cancelFlag("om_flag_1");
    expect(observedArgs[1]).toContain("+flag-cancel");
    expect(observedArgs[1]).toContain("om_flag_1");

    const info1 = await client.getChatInfo("oc_grp_9");
    const info2 = await client.isExternalChat("oc_grp_9");
    expect(info1).toEqual({
      chatId: "oc_grp_9",
      chatType: "group",
      name: "Platform Group",
      external: true,
    });
    expect(info2).toBe(true);
    // Second call must hit cache (only 1 chats.get call total)
    expect(observedArgs.filter((a) => a.includes("chats") && a.includes("get"))).toHaveLength(1);
  });

  it("passes replyAsUser text via stdin (--text -) so @-prefixed replies are not treated as file paths", async () => {
    const observedCalls: Array<{ args: string[]; stdinText?: string }> = [];
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args, opts) => {
      observedCalls.push({ args, stdinText: opts.stdinText });
      return {
        code: 0,
        stdout: '{"ok":true,"data":{"message_id":"om_reply_ok"}}',
        stderr: "",
        timedOut: false,
      };
    });

    const client = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const res = await client.replyAsUser({
      messageId: "om_src_1",
      text: "@Alice 已处理",
      replyInThread: true,
      idempotencyKey: "send-drf_test",
    });

    expect(res.message_id).toBe("om_reply_ok");
    expect(observedCalls).toHaveLength(1);
    expect(observedCalls[0]?.args).toEqual([
      "im",
      "+messages-reply",
      "--as",
      "user",
      "--message-id",
      "om_src_1",
      "--text",
      "-",
      "--format",
      "json",
      "--reply-in-thread",
      "--idempotency-key",
      "send-drf_test",
    ]);
    expect(observedCalls[0]?.stdinText).toBe("@Alice 已处理");
  });
});
