import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { describe, expect, it, vi } from "vitest";
import { createDefaultConfig } from "../src/config/schema.js";
import {
  createOpenCodeCognitiveRuntime,
  extractLastAssistantText,
  resolveSessionDirectory,
} from "../src/opencode/launcher.js";

function createMockPluginContext(locationDirectory: string) {
  const create = vi.fn(async (_input: Record<string, unknown>) => ({ id: "ses_test_001" }));
  const prompt = vi.fn(async (_input: Record<string, unknown>) => ({}));
  const ctx = {
    location: { directory: locationDirectory },
    session: { create, prompt },
  } as unknown as Plugin.Context;
  return { ctx, create, prompt };
}

describe("resolveSessionDirectory", () => {
  it("defaults to home directory (~) instead of plugin fallback directory", () => {
    const resolved = resolveSessionDirectory(undefined, {
      homeDirectory: "/mock/home",
      fallbackDirectory: "/mock/project-a",
    });
    expect(resolved).toBe(path.resolve("/mock/home"));
  });

  it("ignores blank configured directory and still defaults to home directory", () => {
    const resolved = resolveSessionDirectory("   ", {
      homeDirectory: "/mock/home",
      fallbackDirectory: "/mock/project-a",
    });
    expect(resolved).toBe(path.resolve("/mock/home"));
  });

  it("expands tilde (~ and ~/subpath) relative to home directory", () => {
    expect(
      resolveSessionDirectory("~", {
        homeDirectory: "/mock/home",
        fallbackDirectory: "/mock/project-a",
      }),
    ).toBe(path.resolve("/mock/home"));

    expect(
      resolveSessionDirectory("~/workspaces/feishu", {
        homeDirectory: "/mock/home",
        fallbackDirectory: "/mock/project-a",
      }),
    ).toBe(path.resolve(path.join("/mock/home", "workspaces/feishu")));
  });

  it("resolves explicit configured directory path", () => {
    const resolved = resolveSessionDirectory("/mock/custom-project", {
      homeDirectory: "/mock/home",
      fallbackDirectory: "/mock/project-a",
    });
    expect(resolved).toBe(path.resolve("/mock/custom-project"));
  });

  it("falls back to fallbackDirectory only when home directory is unavailable", () => {
    const resolved = resolveSessionDirectory(undefined, {
      homeDirectory: "",
      fallbackDirectory: "/mock/project-a",
    });
    expect(resolved).toBe(path.resolve("/mock/project-a"));
  });
});

describe("createOpenCodeCognitiveRuntime.createAndPrompt session location", () => {
  it("routes sessions to user home directory (~) by default regardless of ctx.location.directory", async () => {
    const { ctx, create, prompt } = createMockPluginContext("/mock/random-repo-a");
    const runtime = createOpenCodeCognitiveRuntime(ctx, {
      getConfig: () => createDefaultConfig(),
    });

    const result = await runtime.createAndPrompt({
      title: "[Feishu] Test triage",
      agent: "feishu-assistant",
      promptBuilder: (sid) => `Handle session ${sid}`,
    });

    expect(result).toEqual({ sessionId: "ses_test_001" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        location: { directory: path.resolve(os.homedir()) },
      }),
    );
    expect(prompt).toHaveBeenCalledWith({
      sessionID: "ses_test_001",
      text: "Handle session ses_test_001",
    });
  });

  it("uses config.runtime.sessionDirectory when params.directory is omitted", async () => {
    const { ctx, create } = createMockPluginContext("/mock/random-repo-b");
    const cfg = createDefaultConfig();
    cfg.runtime.sessionDirectory = "~/custom-assistant-dir";

    const runtime = createOpenCodeCognitiveRuntime(ctx, {
      getConfig: () => cfg,
    });

    await runtime.createAndPrompt({
      title: "[Feishu] Digest",
      agent: "feishu-assistant",
      promptBuilder: () => "Run digest",
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        location: { directory: path.resolve(path.join(os.homedir(), "custom-assistant-dir")) },
      }),
    );
  });

  it("prefers explicit params.directory over config.runtime.sessionDirectory", async () => {
    const { ctx, create } = createMockPluginContext("/mock/random-repo-c");
    const cfg = createDefaultConfig();
    cfg.runtime.sessionDirectory = "/mock/config-dir";

    const runtime = createOpenCodeCognitiveRuntime(ctx, {
      getConfig: () => cfg,
    });

    await runtime.createAndPrompt({
      title: "[Feishu] Explicit dir",
      agent: "feishu-assistant",
      directory: "/mock/explicit-dir",
      promptBuilder: () => "Run task",
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        location: { directory: path.resolve("/mock/explicit-dir") },
      }),
    );
  });
});

describe("extractLastAssistantText & waitForSessionResult (OpenCode V2 SessionMessageInfo contract)", () => {
  it("extracts text from real OpenCode V2 SessionMessageAssistant (type='assistant') and respects afterMessageId", async () => {
    const messages = [
      {
        id: "msg_u1",
        type: "user",
        content: [{ type: "text", text: "查下 DoIP 原因" }],
      },
      {
        id: "msg_a1",
        type: "assistant",
        finish: "stop",
        content: [
          { type: "reasoning", text: "thinking..." },
          { type: "text", text: "第一轮结论：缓冲区未释放。" },
        ],
      },
      {
        id: "msg_u2",
        type: "user",
        content: [{ type: "text", text: "正常路径受影响吗？" }],
      },
      {
        id: "msg_a2",
        type: "assistant",
        finish: "stop",
        content: [{ type: "text", text: "第二轮结论：仅异常断连分支受影响。" }],
      },
    ];

    expect(extractLastAssistantText(messages)).toBe("第二轮结论：仅异常断连分支受影响。");
    expect(extractLastAssistantText(messages, "msg_a1")).toBe("第二轮结论：仅异常断连分支受影响。");
    // When no new assistant reply exists after msg_a2, must NOT replay older turns
    expect(extractLastAssistantText(messages, "msg_a2")).toBeNull();

    // Wire real continueSession + waitForSessionResult against mocked V2 ctx.session
    let round = 0;
    const ctx = {
      location: { directory: "/mock/repo" },
      session: {
        create: vi.fn(),
        prompt: vi.fn(async () => ({})),
        wait: vi.fn(async () => {}),
        context: vi.fn(async () => {
          round += 1;
          // 1st call (before prompt in continueSession): returns turn 1 only
          // 2nd call (after wait in waitForSessionResult): returns turn 1 + turn 2
          return round === 1 ? messages.slice(0, 2) : messages;
        }),
      },
    } as unknown as Plugin.Context;

    const runtime = createOpenCodeCognitiveRuntime(ctx);
    const cont = await runtime.continueSession!({
      sessionId: "ses_v2_1",
      text: "正常路径受影响吗？",
    });
    expect(cont.afterMessageId).toBe("msg_a1");

    const relayed = await runtime.waitForSessionResult!("ses_v2_1", {
      timeoutMs: 1000,
      afterMessageId: cont.afterMessageId,
    });
    expect(relayed.text).toBe("第二轮结论：仅异常断连分支受影响。");
  });
});
