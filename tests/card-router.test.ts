import { afterEach, describe, expect, it, vi } from "vitest";
import { CardActionRouter } from "../src/core/card-router.js";
import { LarkCliClient, type LarkCommandRunner } from "../src/core/lark-client.js";
import { AssistantStorage } from "../src/core/storage.js";

describe("CardActionRouter", () => {
  const stores: AssistantStorage[] = [];

  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
  });

  function makeRouter() {
    const storage = new AssistantStorage(":memory:");
    stores.push(storage);
    const runner = vi.fn().mockResolvedValue({
      code: 0,
      stdout: '{"ok":true,"data":{}}',
      stderr: "",
      timedOut: false,
    });
    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const router = new CardActionRouter(storage, lark, { selfOpenId: "ou_owner" });
    return { storage, lark, runner, router };
  }

  it("blocks unauthorized operators before running any handler", async () => {
    const { router } = makeRouter();
    const handler = vi.fn();
    router.registerAction("draft:send", handler);

    const res = await router.handleRawEvent({
      event_id: "evt_unauth",
      operator_id: "ou_stranger",
      action_value: JSON.stringify({ action: "draft:send", draft_id: "drf_1" }),
    });

    expect(res).toEqual({ ok: false, ignored: true, reason: "unauthorized_operator" });
    expect(handler).not.toHaveBeenCalled();

    // Also fail-closed when router has no owner identity initialized or operator_id is missing
    const { storage, lark } = makeRouter();
    const uninitRouter = new CardActionRouter(storage, lark);
    uninitRouter.registerAction("draft:send", handler);
    const resUninit = await uninitRouter.handleRawEvent({
      event_id: "evt_uninit",
      operator_id: "ou_owner",
      action_value: JSON.stringify({ action: "draft:send", draft_id: "drf_1" }),
    });
    expect(resUninit).toEqual({ ok: false, ignored: true, reason: "unauthorized_operator" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("deduplicates callbacks by event_id and routes to domain handlers with card UI update", async () => {
    const { router, runner } = makeRouter();
    const styleHandler = vi.fn().mockResolvedValue({
      ok: true,
      action: "style:apply",
      updatedCard: { schema: "2.0", header: { title: { content: "已采纳" } } },
    });
    router.registerAction("style:apply", styleHandler);

    const rawEvent = {
      event_id: "evt_dup_1",
      operator_id: "ou_owner",
      token: "c-token-123",
      action_value: JSON.stringify({ action: "style:apply", proposal_id: "stp_1" }),
    };

    const first = await router.handleRawEvent(rawEvent);
    expect(first.ok).toBe(true);
    expect(styleHandler).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledTimes(1); // card update sent

    const second = await router.handleRawEvent(rawEvent);
    expect(second).toEqual({ ok: true, ignored: true, reason: "duplicate_event" });
    expect(styleHandler).toHaveBeenCalledTimes(1);
  });

  it("alerts owner via bot when card handler throws or UI card refresh fails", async () => {
    const storage = new AssistantStorage(":memory:");
    stores.push(storage);
    const alerts: string[] = [];

    const runner = vi.fn(async (_exe: string, args: string[], opts: { stdinText?: string }) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_1",
            identities: { user: { available: true, openId: "ou_owner", userName: "Owner" }, bot: { available: true } },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("/open-apis/interactive/v1/card/update")) {
        return {
          code: 1,
          stdout: '{"ok":false,"error":{"type":"api","message":"card token expired"}}',
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-send") && args.includes("--text")) {
        alerts.push(opts.stdinText ?? "");
        return { code: 0, stdout: '{"ok":true,"data":{"message_id":"om_alert"}}', stderr: "", timedOut: false };
      }
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner, retryTransientTimeouts: false });
    const router = new CardActionRouter(storage, lark, { selfOpenId: "ou_owner" });

    router.registerAction("draft:send", async () => {
      throw new Error("reply scope missing");
    });
    router.registerAction("style:apply", async () => ({
      ok: true,
      action: "style:apply",
      updatedCard: { schema: "2.0", header: { title: { content: "已采纳" } } },
    }));

    await expect(
      router.handleRawEvent({
        event_id: "evt_boom",
        operator_id: "ou_owner",
        message_id: "om_card_1",
        action_value: JSON.stringify({ action: "draft:send", draft_id: "drf_1" }),
      }),
    ).rejects.toThrow(/reply scope missing/);

    const styleRes = await router.handleRawEvent({
      event_id: "evt_update_fail",
      operator_id: "ou_owner",
      token: "c-expired",
      action_value: JSON.stringify({ action: "style:apply", proposal_id: "stp_1" }),
    });
    expect(styleRes.ok).toBe(true);

    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toContain("飞书卡片交互失败 (draft:send)");
    expect(alerts[0]).toContain("reply scope missing");
    expect(alerts[1]).toContain("飞书卡片状态刷新失败 (style:apply)");
    expect(alerts[1]).toContain("card token expired");
  });

  it("falls back to PATCH updateCardMessage when interactive token expires and message_id is present", async () => {
    const storage = new AssistantStorage(":memory:");
    stores.push(storage);
    const calls: string[][] = [];
    const alerts: string[] = [];
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args, opts) => {
      calls.push(args);
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_1",
            identities: { user: { available: true, openId: "ou_owner", userName: "Me" }, bot: { available: true } },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("/open-apis/interactive/v1/card/update")) {
        return {
          code: 1,
          stdout: '{"ok":false,"error":{"type":"api","message":"card token expired"}}',
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("PATCH")) {
        return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
      }
      if (args.includes("+messages-send") && args.includes("--text")) {
        alerts.push(opts.stdinText ?? "");
      }
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner, retryTransientTimeouts: false });
    const router = new CardActionRouter(storage, lark, { selfOpenId: "ou_owner" });
    router.registerAction("draft:send", async () => ({
      ok: true,
      action: "draft:send",
      updatedCard: { schema: "2.0", header: { title: { content: "已发送" } } },
    }));

    const res = await router.handleRawEvent({
      event_id: "evt_fallback_patch",
      operator_id: "ou_owner",
      token: "tok_expired",
      message_id: "om_card_fallback_1",
      action_value: JSON.stringify({ action: "draft:send", draft_id: "drf_1" }),
    });

    expect(res.ok).toBe(true);
    expect(
      calls.some((a) => a.includes("PATCH") && a.some((x) => x.includes("om_card_fallback_1"))),
    ).toBe(true);
    expect(alerts).toHaveLength(0);
  });
});
