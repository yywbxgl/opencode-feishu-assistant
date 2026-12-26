import { afterEach, describe, expect, it, vi } from "vitest";
import { CardActionRouter } from "../src/core/card-router.js";
import { LarkCliClient } from "../src/core/lark-client.js";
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
});
