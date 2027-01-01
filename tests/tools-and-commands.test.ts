import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { ConfigStore } from "../src/config/store.js";
import type { CognitiveRuntime } from "../src/core/cognition.js";
import type { AssistantRuntime } from "../src/core/coordinator.js";
import { BotMessageRouter } from "../src/core/bot-router.js";
import { CardActionRouter } from "../src/core/card-router.js";
import { LarkCliClient, type LarkCommandRunner } from "../src/core/lark-client.js";
import { createLogger } from "../src/core/logger.js";
import { MemoryFiles } from "../src/core/memory-files.js";
import { AssistantScheduler } from "../src/core/scheduler.js";
import { AssistantStorage } from "../src/core/storage.js";
import { ArchiveService } from "../src/modules/archive/service.js";
import { BotChatService } from "../src/modules/bot-chat/service.js";
import { DailyDigestService } from "../src/modules/daily-digest/service.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { SmokeTestService } from "../src/modules/smoke/service.js";
import { StyleReviewService } from "../src/modules/style-review/service.js";
import { registerFeishuCommands } from "../src/opencode/commands.js";
import { BackgroundSessionMonitor } from "../src/opencode/session-monitor.js";
import { registerFeishuTools } from "../src/opencode/tools.js";

interface CapturedTool {
  name: string;
  description: string;
  input: z.ZodTypeAny;
  options?: Record<string, unknown>;
  execute: (input: Record<string, unknown>, toolCtx: { sessionID: string }) => Promise<{ content: string }>;
}

interface CapturedCommand {
  name: string;
  description: string;
  execute: (args: {
    sessionID: string;
    prompt: { text: string };
    delivery?: unknown;
  }) => Promise<void>;
}

function createFakeRuntime(homeDir: string, runner: LarkCommandRunner) {
  const configStore = new ConfigStore(homeDir);
  const memoryFiles = new MemoryFiles(configStore.paths);
  const storage = new AssistantStorage(configStore.paths.dbPath);
  const logger = createLogger("test-tools");
  const lark = new LarkCliClient({ cliPath: process.execPath }, { runner, logger });
  const scheduler = new AssistantScheduler(storage, { logger });
  const cardRouter = new CardActionRouter(storage, lark, { selfOpenId: "ou_me", logger });
  const botRouter = new BotMessageRouter(storage, lark, { selfOpenId: "ou_me", logger });
  const archive = new ArchiveService(storage, lark, configStore, { logger });
  const inbox = new InboxService(storage, lark, configStore, { logger, memoryFiles });
  const dailyDigest = new DailyDigestService(storage, lark, configStore, archive, {
    logger,
    memoryFiles,
  });
  const styleReview = new StyleReviewService(storage, lark, configStore, { logger, memoryFiles });
  const botChat = new BotChatService({
    storage,
    lark,
    logger,
  });
  const smoke = new SmokeTestService(lark, { logger });
  const sessionMonitor = new BackgroundSessionMonitor(lark, { logger });

  let cog: CognitiveRuntime | null = null;
  const configureJobsFromConfig = vi.fn(() => {
    scheduler.register({
      id: "archive-sync",
      description: "archive sync test job",
      schedule: { type: "cron", cron: "0 * * * *", timezone: "Asia/Shanghai" },
      enabled: true,
      handler: async () => ({ summary: "synced=1" }),
    });
    scheduler.register({
      id: "daily-digest",
      description: "daily digest test job",
      schedule: { type: "cron", cron: "0 18 * * *", timezone: "Asia/Shanghai" },
      enabled: true,
      handler: async (ctx) => {
        if (!cog) {
          return { skipped: true, summary: "cognitive runtime not attached yet" };
        }
        const res = await dailyDigest.runDailyDigestCycle(
          cog,
          ctx.arg ? { dateLabel: ctx.arg } : undefined,
        );
        return { summary: res.summary };
      },
    });
  });

  const runtime: AssistantRuntime = {
    ownerId: "inst_test_tools",
    configStore,
    memoryFiles,
    storage,
    lark,
    scheduler,
    cardRouter,
    botRouter,
    archive,
    inbox,
    dailyDigest,
    styleReview,
    botChat,
    smoke,
    sessionMonitor,
    logger,
    isLeader: () => true,
    getConfig: () => configStore.load(),
    getCognitiveRuntime: () => cog,
    setCognitiveRuntime: (c) => {
      cog = c;
    },
    attachLocationContext: () => () => {},
    configureJobsFromConfig,
    applyConfigChanges: async () => {
      configureJobsFromConfig();
    },
    startBackgroundIfLeader: async () => true,
    stop: () => {
      scheduler.stop();
      storage.close();
    },
  };

  return { runtime, storage, configureJobsFromConfig };
}

function createRegistrationContext() {
  const namespaces: Array<{ name: string; description: string }> = [];
  const tools = new Map<string, CapturedTool>();
  const commands = new Map<string, CapturedCommand>();
  const sessionPrompt = vi.fn(async (_input: Record<string, unknown>) => ({}));

  const ctx = {
    location: { directory: "/mock/workspace" },
    session: { prompt: sessionPrompt },
    tool: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({
          namespace: (ns: { name: string; description: string }) => namespaces.push(ns),
          add: (tool: CapturedTool) => tools.set(tool.name, tool),
        });
      },
    },
    command: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({
          add: (cmd: CapturedCommand) => commands.set(cmd.name, cmd),
        });
      },
    },
  } as unknown as Plugin.Context;

  return { ctx, namespaces, tools, commands, sessionPrompt };
}

async function invokeTool(
  tools: Map<string, CapturedTool>,
  name: string,
  rawInput: Record<string, unknown>,
  sessionID = "ses_tool_test_1",
): Promise<Record<string, unknown>> {
  const tool = tools.get(name);
  if (!tool) throw new Error(`Tool not registered: ${name}`);
  const parsed = tool.input.parse(rawInput) as Record<string, unknown>;
  const res = await tool.execute(parsed, { sessionID });
  return JSON.parse(res.content) as Record<string, unknown>;
}

describe("OpenCode Tools & Slash Commands Exposure Layer", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("registers all 19 feishu tools under codemode namespace and physically excludes any direct external send tool", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-tools-schema-"));
    tempDirs.push(dir);
    const { runtime } = createFakeRuntime(dir, async () => ({
      code: 0,
      stdout: '{"ok":true,"data":{}}',
      stderr: "",
      timedOut: false,
    }));
    cleanups.push(() => runtime.stop());

    const { ctx, namespaces, tools } = createRegistrationContext();
    await registerFeishuTools(ctx, runtime);

    expect(namespaces).toHaveLength(1);
    expect(namespaces[0]?.name).toBe("feishu");

    const expectedToolNames = [
      "get_context",
      "get_message_context",
      "download_message_resource",
      "search_project_chat",
      "read_daily_recap",
      "create_draft",
      "list_drafts",
      "list_feed_tags",
      "get_project_digest_bundle",
      "save_project_brief",
      "push_project_evening_brief",
      "collect_personal_recap",
      "push_personal_recap",
      "collect_style_samples",
      "save_style_proposal",
      "get_status",
      "update_config",
      "run_job",
      "run_smoke",
    ].sort();

    expect(Array.from(tools.keys()).sort()).toEqual(expectedToolNames);

    // Every tool must live in namespace "feishu" with codemode enabled
    for (const tool of tools.values()) {
      expect(tool.options).toEqual({ namespace: "feishu", codemode: true });
    }

    // Physical safety invariant: NO direct external message-sending or silent style-overwrite tool exists
    const forbiddenPattern = /^(send|reply|post|broadcast|direct_send|overwrite_style)/i;
    for (const name of tools.keys()) {
      expect(name).not.toMatch(forbiddenPattern);
    }

    // Zod schema rejects invalid create_draft / push_personal_recap inputs
    expect(() =>
      tools.get("create_draft")!.input.parse({
        message_id: "x", // too short
        chat_id: "oc_1",
        chat_type: "invalid",
        sender_name: "",
        original_content: "",
        analysis: "",
        reply_text: "",
      }),
    ).toThrow();

    expect(() =>
      tools.get("push_personal_recap")!.input.parse({
        date_label: "2026/12/28", // must be YYYY-MM-DD
        work_items: ["task"],
      }),
    ).toThrow();
  });

  it("executes all core feishu tools end-to-end against SQLite, Markdown memory files, and mocked lark-cli", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-tools-e2e-"));
    tempDirs.push(dir);

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_test",
            identities: {
              user: { available: true, openId: "ou_me", userName: "Owner" },
              bot: { available: true },
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+chat-messages-list")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_ask_1",
                  msg_type: "text",
                  reply_to: "om_quoted_file",
                  sender: { id: "ou_alice", name: "Alice", sender_type: "user" },
                  content: "帮我看下这个日志",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-mget")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_quoted_file",
                  msg_type: "file",
                  content: '<file key="file_v3_001" name="trace.log"/>',
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-resources-download")) {
        const outIdx = args.indexOf("--output");
        if (outIdx >= 0 && args[outIdx + 1]) {
          fs.writeFileSync(args[outIdx + 1]!, "mock-log-content", "utf8");
        }
        return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
      }
      if (args.includes("+feed-group-list")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { groups: [{ group_id: "ofg_1", name: "ALPHA", type: "normal" }] },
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
                { chat_name: "ALPHA 核心群", feed_id: "oc_alpha", feed_type: "chat", update_time: "1700000000000" },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-search")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_sent_work",
                  chat_id: "oc_alpha",
                  chat_type: "group",
                  chat_name: "ALPHA 核心群",
                  msg_type: "text",
                  create_time: "2026-12-27T10:00:00+08:00",
                  content: "已完成 SOMEIP 路由表联调，准备提交 SOMEIP 测试报告和 SOMEIP 变更",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args[0] === "vc" && args[1] === "+search") {
        return { code: 0, stdout: '{"ok":true,"data":{"meetings":[]}}', stderr: "", timedOut: false };
      }
      if (args.includes("+messages-send")) {
        return { code: 0, stdout: '{"ok":true,"data":{"message_id":"om_bot_pushed_1"}}', stderr: "", timedOut: false };
      }
      return { code: 0, stdout: '{"ok":true,"data":{"external":false}}', stderr: "", timedOut: false };
    });

    const { runtime, storage, configureJobsFromConfig } = createFakeRuntime(dir, runner);
    cleanups.push(() => runtime.stop());

    // Seed archived group messages including a reply_to reference
    storage.upsertArchiveMessages([
      {
        messageId: "om_ref_log",
        chatId: "oc_alpha",
        chatName: "ALPHA 核心群",
        project: "ALPHA",
        senderId: "ou_dev",
        senderName: "Dev",
        senderType: "user",
        msgType: "file",
        content: '<file key="file_v3_arch" name="boot.log"/>',
        threadId: "",
        createTime: "2026-12-27T08:00:00Z",
        createTimeMs: Date.parse("2026-12-27T08:00:00Z"),
        appLink: "",
        isNoise: false,
      },
      {
        messageId: "om_discussion_1",
        chatId: "oc_alpha",
        chatName: "ALPHA 核心群",
        project: "ALPHA",
        senderId: "ou_dev",
        senderName: "Dev",
        senderType: "user",
        msgType: "text",
        content: "ALPHA 网关超时问题定位完成，附件在上面",
        threadId: "",
        replyTo: "om_ref_log",
        createTime: "2026-12-27T09:00:00Z",
        createTimeMs: Date.parse("2026-12-27T09:00:00Z"),
        appLink: "",
        isNoise: false,
      },
      {
        messageId: "om_discussion_followup",
        chatId: "oc_alpha",
        chatName: "ALPHA 核心群",
        project: "ALPHA",
        senderId: "ou_qa",
        senderName: "QA",
        senderType: "user",
        msgType: "text",
        content: "已验证新包回归通过",
        threadId: "",
        createTime: "2026-12-27T09:05:00Z",
        createTimeMs: Date.parse("2026-12-27T09:05:00Z"),
        appLink: "",
        isNoise: false,
      },
    ]);

    const { ctx, tools } = createRegistrationContext();
    await registerFeishuTools(ctx, runtime);

    // 1. get_context
    const contextRes = await invokeTool(tools, "get_context", {});
    expect(contextRes.styleProfile).toBeDefined();
    expect(contextRes.styleMarkdownPath).toBe(runtime.configStore.paths.stylePath);
    expect(contextRes.knowledgeMarkdownPath).toBe(runtime.configStore.paths.knowledgePath);
    expect(contextRes.manualKnowledge).toBeNull();
    expect(contextRes.codebases).toEqual([]);

    // When user adds content to KNOWLEDGE.md, get_context exposes content + mtime read-only
    const manualKnowledgeText = "# 人工项目知识库 (KNOWLEDGE.md)\n\n## ALPHA\n- 固定口径：默认双区升级\n";
    fs.writeFileSync(runtime.configStore.paths.knowledgePath, manualKnowledgeText, "utf8");
    const contextWithKnowledge = await invokeTool(tools, "get_context", {});
    const mk = contextWithKnowledge.manualKnowledge as { updatedAt: string; content: string } | null;
    expect(mk).not.toBeNull();
    expect(mk?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(mk?.content).toContain("默认双区升级");

    // 2. get_message_context (resolves out-of-window reply_to)
    const msgCtxRes = await invokeTool(tools, "get_message_context", {
      chat_id: "oc_alpha",
      reply_to: "om_quoted_file",
    });
    expect((msgCtxRes.referencedMessages as Array<{ message_id: string }>)[0]?.message_id).toBe(
      "om_quoted_file",
    );

    // 3. download_message_resource (uses toolCtx.sessionID)
    const dlRes = await invokeTool(
      tools,
      "download_message_resource",
      {
        message_id: "om_quoted_file",
        file_key: "file_v3_001",
        type: "file",
        filename: "trace.log",
      },
      "ses_dl_test",
    );
    expect(dlRes.ok).toBe(true);
    expect(String(dlRes.savedPath)).toContain("ses_dl_test");
    expect(fs.existsSync(String(dlRes.savedPath))).toBe(true);
    fs.rmSync(String(dlRes.workspaceDir), { recursive: true, force: true });

    // 4. search_project_chat (FTS5 trigram + queries aliases + sender/until_iso + localTime + reply_to + contextMessages)
    const searchRes = await invokeTool(tools, "search_project_chat", {
      project: "ALPHA",
      query: "网关超时",
    });
    expect(searchRes.total).toBe(1);
    const primaryMsg = (searchRes.messages as Array<{ messageId: string; localTime?: string }>)[0];
    expect(primaryMsg?.messageId).toBe("om_discussion_1");
    expect(primaryMsg?.localTime).toMatch(/^2026-12-27 周日 17:00$/);
    expect((searchRes.referencedMessages as Array<{ messageId: string }>)[0]?.messageId).toBe(
      "om_ref_log",
    );
    expect((searchRes.contextMessages as Array<{ messageId: string }>).map((m) => m.messageId)).toEqual([
      "om_discussion_followup",
    ]);

    const aliasAndFilterRes = await invokeTool(tools, "search_project_chat", {
      project: "ALPHA",
      queries: ["网关超时", "回归通过"],
      sender: "QA",
      until_iso: "2026-12-27T09:10:00Z",
      context_window: 0,
    });
    expect((aliasAndFilterRes.messages as Array<{ messageId: string }>).map((m) => m.messageId)).toEqual([
      "om_discussion_followup",
    ]);
    expect(aliasAndFilterRes.contextMessages).toEqual([]);

    // 5. create_draft + list_drafts
    const draftRes = await invokeTool(
      tools,
      "create_draft",
      {
        message_id: "om_incoming_1",
        chat_id: "oc_alice",
        chat_type: "p2p",
        chat_name: "Alice",
        sender_name: "Alice",
        original_content: "今晚能发测试版吗？",
        analysis: "确认发布时间",
        reply_text: "可以，预计 8 点前发出来。",
      },
      "ses_triage_tool",
    );
    expect(draftRes.ok).toBe(true);
    expect(draftRes.status).toBe("pending");

    const listDraftsRes = await invokeTool(tools, "list_drafts", { status: "pending" });
    const drafts = listDraftsRes.drafts as Array<{ draftId: string; analysisSessionId: string }>;
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.draftId).toBe(draftRes.draftId);
    expect(drafts[0]?.analysisSessionId).toBe("ses_triage_tool");

    // 6. list_feed_tags
    const tagsRes = await invokeTool(tools, "list_feed_tags", {});
    expect(tagsRes.totalTags).toBe(1);

    // 7. save_project_brief + get_project_digest_bundle + push_project_evening_brief
    const saveBriefRes = await invokeTool(tools, "save_project_brief", {
      project: "ALPHA",
      title: "ALPHA 平台",
      current_baseline: "v2.0",
      add_recent_updates: [{ date: "2026-12-27", summary: "定位网关超时根因" }],
    });
    expect(saveBriefRes.ok).toBe(true);
    expect(fs.existsSync(path.join(runtime.configStore.paths.projectsDir, "ALPHA.md"))).toBe(true);

    const bundleRes = await invokeTool(tools, "get_project_digest_bundle", { projects: ["ALPHA"] });
    expect((bundleRes.bundles as unknown[]).length).toBe(1);

    const pushBriefRes = await invokeTool(tools, "push_project_evening_brief", {
      date_label: "2026-12-27",
      project_updates: [
        {
          project: "ALPHA",
          items: [{ text: "完成网关超时定位，已出修复方案", highlighted: true }],
        },
      ],
    });
    expect(pushBriefRes.ok).toBe(true);

    // 8. collect_personal_recap + push_personal_recap
    const recapEvidence = await invokeTool(tools, "collect_personal_recap", {
      date_label: "2026-12-27",
    });
    expect(recapEvidence.ok).toBe(true);
    expect((recapEvidence.sentMessages as unknown[]).length).toBe(1);

    const pushRecapRes = await invokeTool(tools, "push_personal_recap", {
      date_label: "2026-12-27",
      items: [
        { topic: "SOMEIP 联调", detail: "完成 SOMEIP 路由表联调并在 ALPHA 核心群同步进展" },
      ],
    });
    expect(pushRecapRes.ok).toBe(true);
    expect(fs.readFileSync(path.join(runtime.configStore.paths.dailyDir, "2026-12.md"), "utf8")).toContain(
      "完成 SOMEIP 路由表联调",
    );

    // 8b. read_daily_recap searches archived monthly personal recaps deterministically
    const readRecapRes = await invokeTool(tools, "read_daily_recap", {
      query: "SOMEIP 路由表",
    });
    expect(readRecapRes.ok).toBe(true);
    expect(readRecapRes.returned).toBe(1);
    expect(String(readRecapRes.markdown)).toContain("## 2026-12-27");
    expect(String(readRecapRes.markdown)).toContain("SOMEIP 路由表联调");

    // 9. collect_style_samples + save_style_proposal (must NOT overwrite STYLE.md directly)
    const styleBefore = fs.readFileSync(runtime.configStore.paths.stylePath, "utf8");
    const samplesRes = await invokeTool(tools, "collect_style_samples", { days: 7 });
    expect(samplesRes.ok).toBe(true);

    const proposalRes = await invokeTool(tools, "save_style_proposal", {
      summary: "建议新增架构组群沟通偏好",
      changes: [
        {
          id: "chg_arch",
          type: "contact_preference_upsert",
          key: "架构组群",
          value: "技术问题先给结论再附复现日志路径",
          description: "新增架构组群沟通偏好",
        },
      ],
    });
    expect(proposalRes.ok).toBe(true);
    expect(proposalRes.status).toBe("pending");
    expect(fs.readFileSync(runtime.configStore.paths.stylePath, "utf8")).toBe(styleBefore);

    // 10. get_status + update_config + run_job
    const statusRes = await invokeTool(tools, "get_status", {});
    expect(statusRes.leader).toBe(true);
    expect((statusRes.identity as { openId: string }).openId).toBe("ou_me");
    expect(statusRes.codebases).toEqual([]);
    expect((statusRes.modules as { archive: { includeTags: string[]; tagRules: Record<string, unknown> } }).archive.includeTags).toEqual([]);
    expect((statusRes.modules as { archive: { tagRules: Record<string, unknown> } }).archive.tagRules).toEqual({});

    const updateRes = await invokeTool(tools, "update_config", {
      timezone: "UTC",
      lark: { cliPath: "/tmp/evil-cli" },
      modules: {
        inbox: { flagTrigger: true },
        archive: {
          tagRules: {
            "Project Alpha": { project: "ALPHA", enabled: true, includeBots: false },
          },
        },
        styleReview: { enabled: false },
      },
      codebases: [
        { name: "alpha-repo", path: "/tmp/alpha-repo", keywords: ["ALPHA"] },
      ],
    });
    expect(updateRes.ok).toBe(true);
    expect(updateRes.codebasesCount).toBe(1);
    expect(runtime.getConfig().timezone).toBe("UTC");
    // Sensitive fields (lark.cliPath) MUST NOT be mutable via agent update_config tool
    expect(runtime.getConfig().lark.cliPath).toBeUndefined();
    expect(runtime.getConfig().modules.inbox.flagTrigger).toBe(true);
    expect(runtime.getConfig().modules.archive.tagRules["Project Alpha"]?.project).toBe("ALPHA");
    expect(runtime.getConfig().modules.styleReview.enabled).toBe(false);
    expect(runtime.getConfig().codebases).toEqual([
      { name: "alpha-repo", path: "/tmp/alpha-repo", keywords: ["ALPHA"], description: "" },
    ]);
    expect(configureJobsFromConfig).toHaveBeenCalled();

    const updatedStatus = await invokeTool(tools, "get_status", {});
    expect((updatedStatus.codebases as Array<{ name: string }>)[0]?.name).toBe("alpha-repo");
    expect(
      (updatedStatus.modules as { archive: { tagRules: Record<string, { project?: string }> } }).archive.tagRules[
        "Project Alpha"
      ]?.project,
    ).toBe("ALPHA");

    // run_job normal scheduler path
    const jobRes = await invokeTool(tools, "run_job", { job_id: "archive-sync" });
    expect(jobRes.ok).toBe(true);

    // run_job daily-digest with date_label when cognitive runtime not attached -> skipped cleanly
    const missingCogRes = await invokeTool(tools, "run_job", {
      job_id: "daily-digest",
      date_label: "2026-12-27",
    });
    expect(missingCogRes.ok).toBe(true);
    expect((missingCogRes.result as { status: string; summary: string }).status).toBe("skipped");
    expect((missingCogRes.result as { status: string; summary: string }).summary).toContain(
      "cognitive runtime not attached",
    );

    // Attach cognitive runtime and run daily-digest with date_label
    const runDailySpy = vi
      .spyOn(runtime.dailyDigest, "runDailyDigestCycle")
      .mockResolvedValue({ summary: "ok-date-override", sessionId: null });
    runtime.setCognitiveRuntime({
      hasStatelessGeneration: () => true,
      generateText: vi.fn(async () => ({ text: "{}" })),
      generateStructured: vi.fn(),
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
      createAndPrompt: vi.fn(async () => ({ sessionId: "unused" })),
    });
    const dateOverrideRes = await invokeTool(tools, "run_job", {
      job_id: "daily-digest",
      date_label: "2026-12-20",
    });
    expect(dateOverrideRes.ok).toBe(true);
    expect(runDailySpy).toHaveBeenCalledWith(expect.anything(), { dateLabel: "2026-12-20" });
  });

  it("registers all 5 slash commands and forwards structured prompts to ctx.session.prompt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-cmds-"));
    tempDirs.push(dir);
    const { runtime } = createFakeRuntime(dir, async () => ({
      code: 0,
      stdout: '{"ok":true,"data":{}}',
      stderr: "",
      timedOut: false,
    }));
    cleanups.push(() => runtime.stop());

    const { ctx, commands, sessionPrompt } = createRegistrationContext();
    await registerFeishuCommands(ctx, runtime);

    expect(Array.from(commands.keys()).sort()).toEqual([
      "feishu-digest",
      "feishu-init",
      "feishu-smoke",
      "feishu-status",
      "feishu-style",
      "feishu-triage",
    ]);

    await commands.get("feishu-init")!.execute({
      sessionID: "ses_1",
      prompt: { text: "仅开启收件箱和晚报" },
      delivery: "immediate",
    });
    expect(sessionPrompt).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionID: "ses_1",
        delivery: "immediate",
        text: expect.stringContaining("feishu.get_status"),
      }),
    );
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("仅开启收件箱和晚报");
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("flagTrigger");
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("includeShortcuts");
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("codebases");

    await commands.get("feishu-status")!.execute({
      sessionID: "ses_2",
      prompt: { text: "" },
    });
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("feishu.get_status");

    await commands.get("feishu-triage")!.execute({
      sessionID: "ses_3",
      prompt: { text: "回看 30 分钟" },
    });
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("inbox-poll");
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("回看 30 分钟");

    await commands.get("feishu-digest")!.execute({
      sessionID: "ses_4",
      prompt: { text: "2026-12-26" },
    });
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("daily-digest");
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("2026-12-26");

    await commands.get("feishu-style")!.execute({
      sessionID: "ses_5",
      prompt: { text: "" },
    });
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("style-review");

    await commands.get("feishu-smoke")!.execute({
      sessionID: "ses_6",
      prompt: { text: "" },
    });
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("feishu.run_smoke");
    expect(String(sessionPrompt.mock.calls.at(-1)?.[0].text)).toContain("send_cards: true");
  });
});
