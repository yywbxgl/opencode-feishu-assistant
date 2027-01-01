import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { LarkCliClient, type LarkCommandRunner } from "../src/core/lark-client.js";
import { AssistantStorage } from "../src/core/storage.js";
import { ArchiveService } from "../src/modules/archive/service.js";
import {
  collectPersonalDayEvidence,
  deliverPersonalRecapCard,
  getTargetDateWindow,
} from "../src/modules/daily-digest/personal-recap.js";
import { buildPersonalRecapCard } from "../src/core/card-templates.js";
import {
  mergeProjectBrief,
  parseProjectBriefPayload,
  renderProjectBriefMarkdown,
} from "../src/modules/daily-digest/project-briefs.js";
import { DailyDigestService } from "../src/modules/daily-digest/service.js";
import type { CognitiveRuntime } from "../src/core/cognition.js";

function makeL2OnlyRuntime(
  createAndPrompt: CognitiveRuntime["createAndPrompt"],
): CognitiveRuntime {
  return {
    hasStatelessGeneration: () => false,
    generateText: vi.fn(async () => {
      throw new Error("stateless disabled");
    }),
    generateStructured: vi.fn(async () => {
      throw new Error("stateless disabled");
    }),
    sendPhonePush: vi.fn(async () => {}),
    clearPhonePush: vi.fn(async () => {}),
    createAndPrompt,
  };
}

describe("Dual-track DailyDigest module (project briefs + personal daily recap)", () => {
  const tempDirs: string[] = [];
  const stores: AssistantStorage[] = [];

  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("merges three-section project briefs incrementally without losing evergreen knowledge", () => {
    const initial = mergeProjectBrief(parseProjectBriefPayload(null), {
      summary: "Core diagnostic platform",
      currentBaseline: "v1.0",
      upsertDecisions: [{ date: "2026-12-01", topic: "DoIP", conclusion: "Use ISO 13400", source: "Arch" }],
      upsertLinks: [{ title: "Jira Board", url: "https://jira.local/1", note: "" }],
      addRecentUpdates: [{ date: "2026-12-25", summary: "Finished DV test" }],
    });

    const updated = mergeProjectBrief(initial, {
      currentBaseline: "v1.1",
      upsertDecisions: [{ date: "2026-12-26", topic: "OTA", conclusion: "Enable dual bank", source: "Meeting" }],
      addRecentUpdates: [{ date: "2026-12-26", summary: "Released v1.1" }],
    });

    expect(updated.currentBaseline).toBe("v1.1");
    expect(updated.decisions).toHaveLength(2);
    expect(updated.links).toHaveLength(1);
    expect(updated.recentUpdates[0]?.date).toBe("2026-12-26");

    const md = renderProjectBriefMarkdown("ALPHA", "Alpha 活文档", updated, "2026-12-26T14:00:00Z");
    expect(md).toContain("feishu.save_project_brief");
    expect(md).toContain("## 一、项目画像");
    expect(md).toContain("## 二、当前动态态势");
    expect(md).toContain("## 三、持久知识沉淀");
    expect(md).toContain("**核心文档与常用入口**");
    expect(md).toContain("v1.1");
  });

  it("collects personal sent messages (excluding self-chat/acks) + attended meetings, and delivers Card 2.0", async () => {
    const win = getTargetDateWindow("2026-12-26", "Asia/Shanghai");
    expect(win.startIso).toBe("2026-12-26T00:00:00+08:00");
    expect(win.endIso).toBe("2026-12-26T23:59:59+08:00");

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_1",
            identities: {
              user: { available: true, openId: "ou_me", userName: "Me" },
              bot: { available: true },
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
                  message_id: "om_self",
                  chat_id: "oc_self",
                  chat_type: "p2p",
                  chat_partner: { open_id: "ou_me", name: "Me" },
                  msg_type: "text",
                  content: "给自己发个备忘",
                },
                {
                  message_id: "om_ack",
                  chat_id: "oc_grp",
                  chat_type: "group",
                  msg_type: "text",
                  content: "收到",
                },
                {
                  message_id: "om_work",
                  chat_id: "oc_grp",
                  chat_type: "group",
                  chat_name: "诊断群",
                  parent_id: "om_parent",
                  msg_type: "text",
                  create_time: "2026-12-26T10:00:00+08:00",
                  content: "已复现并提交了 DoIP 超时修复 patch",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-mget") && args.includes("user")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { messages: [{ message_id: "om_parent", content: "DoIP 超时问题有进展吗？" }] },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args[0] === "vc" && args[1] === "+search") {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, data: { meetings: [{ meeting_id: "mt_1", topic: "架构评审" }] } }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args[0] === "vc" && args[1] === "meeting") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              meeting: {
                topic: "架构评审",
                participants: [{ id: "ou_me", first_join_time: "1798180800", final_leave_time: "1798184400" }],
                start_time: "14:00",
                end_time: "15:00",
              },
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args[0] === "vc" && args[1] === "+detail") {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, data: { note_id: "note_1", summary: "确认采用插件化重构方案" } }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-send")) {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, data: { message_id: "om_recap_bot" } }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const evidence = await collectPersonalDayEvidence(lark, { dateLabel: "2026-12-26" });
    expect(evidence.sentMessages).toHaveLength(1);
    expect(evidence.sentMessages[0]?.replyToContent).toContain("DoIP 超时问题");
    expect(evidence.meetings).toHaveLength(1);
    expect(evidence.meetings[0]?.detailSnippet).toContain("插件化重构");

    const delivered = await deliverPersonalRecapCard(lark, {
      dateLabel: "2026-12-26",
      items: [
        { topic: "DoIP 修复", detail: "提交了 DoIP 修复并参加架构评审会" },
      ],
    });
    expect(delivered.ok).toBe(true);
    expect(delivered.messageId).toBe("om_recap_bot");
  });

  it("sends lightweight 0-token empty notices instead of silent skip when tracks have no new activity", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-digest-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const sentCards: Array<{ args: string[]; stdinText?: string }> = [];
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
      if (args.includes("+messages-send")) {
        sentCards.push({ args, stdinText: opts.stdinText });
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, data: { message_id: `om_empty_${sentCards.length}` } }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: '{"ok":true,"data":{"messages":[],"meetings":[]}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const archive = new ArchiveService(storage, lark, cfgStore);
    const digest = new DailyDigestService(storage, lark, cfgStore, archive);

    const createAndPrompt = vi.fn<CognitiveRuntime["createAndPrompt"]>();
    const res = await digest.runDailyDigestCycle(makeL2OnlyRuntime(createAndPrompt), {
      dateLabel: "2026-12-26",
    });
    expect(res.sessionId).toBeNull();
    expect(createAndPrompt).not.toHaveBeenCalled();
    expect(sentCards).toHaveLength(2);
    expect(sentCards[0]?.stdinText).toContain("今日暂无新增项目群实质讨论");
    expect(sentCards[1]?.stdinText).toContain("今日未检测到本人发送的工作消息或已结束会议");
  });

  it("alerts owner via bot when personal recap evidence collection fails during daily digest", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-digest-err-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const alerts: string[] = [];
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
      if (args.includes("+messages-search")) {
        return {
          code: 1,
          stdout: '{"ok":false,"error":{"type":"api","message":"im search scope missing"}}',
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+messages-send") && args.includes("--text")) {
        alerts.push(opts.stdinText ?? "");
        return { code: 0, stdout: '{"ok":true,"data":{"message_id":"om_alert_1"}}', stderr: "", timedOut: false };
      }
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner, retryTransientTimeouts: false });
    const archive = new ArchiveService(storage, lark, cfgStore);
    const digest = new DailyDigestService(storage, lark, cfgStore, archive);

    const createAndPrompt = vi.fn<CognitiveRuntime["createAndPrompt"]>();
    const res = await digest.runDailyDigestCycle(makeL2OnlyRuntime(createAndPrompt), {
      dateLabel: "2026-12-26",
    });
    expect(res.sessionId).toBeNull();
    expect(res.summary).toContain("personal-error-alert");
    expect(alerts.some((a) => a.includes("个人晚报数据采集失败") && a.includes("im search scope missing"))).toBe(true);
  });

  it("builds personal recap Card 2.0 and archives newest-first into monthly daily/YYYY-MM.md idempotently", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-daily-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const card = buildPersonalRecapCard({
      dateLabel: "2026-12-25",
      items: [
        { topic: "DoIP 审查", detail: "完成 DoIP 审查并在排期会同步状态" },
      ],
    });
    expect((card.config as Record<string, unknown>).width_mode).toBe("fill");
    expect((card.header as Record<string, unknown>).template).toBe("turquoise");
    expect(JSON.stringify(card.header)).toContain("共 1 项工作与沟通记录");
    expect(JSON.stringify(card)).toContain("**DoIP 审查**：完成 DoIP 审查并在排期会同步状态");
    expect(JSON.stringify(card)).not.toContain("今天做了什么");
    expect(JSON.stringify(card)).not.toContain("**沟通**");

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      if (args.includes("status")) {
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
      if (args.includes("+messages-send")) {
        return { code: 0, stdout: '{"ok":true,"data":{"message_id":"om_recap_1"}}', stderr: "", timedOut: false };
      }
      return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const archive = new ArchiveService(storage, lark, cfgStore);
    const digest = new DailyDigestService(storage, lark, cfgStore, archive);

    const expectedMonthPath = path.join(cfgStore.paths.dailyDir, "2026-12.md");
    const first = await digest.pushPersonalRecap({
      dateLabel: "2026-12-24",
      items: [
        { topic: "模块接口", detail: "梳理模块接口并与架构组对齐方案" },
      ],
    });
    expect(first.ok).toBe(true);
    expect(first.dailyAction).toBe("inserted");
    expect(first.dailyPath).toBe(expectedMonthPath);

    const second = await digest.pushPersonalRecap({
      dateLabel: "2026-12-25",
      items: [
        { topic: "DoIP 审查", detail: "完成 DoIP 审查" },
        { topic: "排期会", detail: "参加排期会" },
      ],
    });
    expect(second.dailyAction).toBe("inserted");

    const updated = await digest.pushPersonalRecap({
      dateLabel: "2026-12-25",
      items: [
        { topic: "DoIP 审查", detail: "完成 DoIP 审查并合入修复" },
      ],
    });
    expect(updated.dailyAction).toBe("updated");

    const dailyMd = fs.readFileSync(expectedMonthPath, "utf8");
    const idx25 = dailyMd.indexOf("## 2026-12-25");
    const idx24 = dailyMd.indexOf("## 2026-12-24");
    expect(idx25).toBeGreaterThan(-1);
    expect(idx24).toBeGreaterThan(idx25);
    expect(dailyMd).toContain("完成 DoIP 审查并合入修复");
    expect(dailyMd).not.toContain("参加排期会");
    expect(dailyMd).toContain("梳理模块接口");

    // Verify same-day updated recap uses a distinct idempotency key so Feishu doesn't drop the refreshed card
    const sendCalls = runner.mock.calls.filter((c) => c[1].includes("+messages-send"));
    const keyFor = (args: string[]) => {
      const idx = args.indexOf("--idempotency-key");
      return idx >= 0 ? args[idx + 1] : "";
    };
    const keyDay25First = keyFor(sendCalls[1]![1]);
    const keyDay25Updated = keyFor(sendCalls[2]![1]);
    expect(keyDay25First).not.toBe("");
    expect(keyDay25Updated).not.toBe(keyDay25First);
  });

  it("deduplicates same-date recentUpdates and caps history to 7 newest days when merging project briefs", () => {
    const seeded = parseProjectBriefPayload(
      JSON.stringify({
        summary: "  Core Platform  ",
        currentBaseline: "  v1.0  ",
        recentUpdates: [
          { date: "2026-12-25", summary: "上午完成初版构建" },
          { date: "2026-12-24", summary: "完成需求冻结" },
          { date: "2026-12-23", summary: "D3" },
          { date: "2026-12-22", summary: "D4" },
          { date: "2026-12-21", summary: "D5" },
          { date: "2026-12-20", summary: "D6" },
          { date: "2026-12-19", summary: "D7" },
          { date: "2026-12-18", summary: "D8 should be trimmed" },
        ],
      }),
    );
    expect(seeded.recentUpdates).toHaveLength(7);
    expect(seeded.recentUpdates.at(-1)?.date).toBe("2026-12-19");

    const merged = mergeProjectBrief(seeded, {
      addRecentUpdates: [
        { date: "2026-12-25", summary: "完成初版构建并交付测试" },
        { date: "2026-12-26", summary: "完成回归验证" },
      ],
    });
    expect(merged.recentUpdates).toHaveLength(7);
    expect(merged.recentUpdates[0]).toEqual({ date: "2026-12-26", summary: "完成回归验证" });
    expect(merged.recentUpdates[1]).toEqual({ date: "2026-12-25", summary: "完成初版构建并交付测试" });
    expect(merged.recentUpdates.at(-1)?.date).toBe("2026-12-20");

    const md = renderProjectBriefMarkdown("ALPHA", "Alpha 活文档", merged, "2026-12-26T10:00:00Z");
    expect(md).not.toContain("2026-12-19");
    expect(md).not.toMatch(/^- $/m);
  });

  it("excludes bot P2P DMs (both via chat_partner metadata and via bot reply in same-day context) from personal recap", async () => {
    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_my_bot",
            identities: { user: { available: true, openId: "ou_me", userName: "Me" }, bot: { available: true } },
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
                  message_id: "om_bot_meta",
                  chat_id: "oc_bot_1",
                  chat_type: "p2p",
                  chat_partner: { id: "cli_my_bot", name: "My Assistant Bot" },
                  msg_type: "text",
                  create_time: "2026-12-31T09:00:00+08:00",
                  content: "状态",
                },
                {
                  message_id: "om_bot_ctx",
                  chat_id: "oc_bot_2",
                  chat_type: "p2p",
                  chat_partner: { name: "Assistant CLI" },
                  msg_type: "text",
                  create_time: "2026-12-31T10:00:00+08:00",
                  content: "冒烟",
                },
                {
                  message_id: "om_human",
                  chat_id: "oc_human_1",
                  chat_type: "p2p",
                  chat_partner: { open_id: "ou_colleague", name: "Alice" },
                  msg_type: "text",
                  create_time: "2026-12-31T11:00:00+08:00",
                  content: "已确认接口字段定义并提交代码",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("+chat-messages-list")) {
        const chatIdx = args.indexOf("--chat-id");
        const chatId = chatIdx >= 0 ? args[chatIdx + 1] : "";
        if (chatId === "oc_bot_2") {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                messages: [
                  {
                    message_id: "om_bot_ctx",
                    sender: { id: "ou_me", name: "Me", sender_type: "user" },
                    create_time: "2026-12-31T10:00:00+08:00",
                    content: "冒烟",
                  },
                  {
                    message_id: "om_bot_reply",
                    sender: { id: "cli_my_bot", name: "Assistant CLI", sender_type: "app" },
                    create_time: "2026-12-31T10:00:05+08:00",
                    content: "端到端冒烟测试 9/9 通过",
                  },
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
                  message_id: "om_human",
                  sender: { id: "ou_me", name: "Me", sender_type: "user" },
                  create_time: "2026-12-31T11:00:00+08:00",
                  content: "已确认接口字段定义并提交代码",
                },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: '{"ok":true,"data":{"meetings":[]}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const evidence = await collectPersonalDayEvidence(lark, {
      dateLabel: "2026-12-31",
      includeMeetings: false,
    });

    expect(evidence.sentMessages.map((m) => m.messageId)).toEqual(["om_human"]);
    expect(evidence.conversationContexts.map((c) => c.chatId)).toEqual(["oc_human_1"]);
  });

  it("injects matching KNOWLEDGE.md section with mtime into project evening digest distillation and never modifies KNOWLEDGE.md", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-digest-knowledge-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    cfgStore.update((cfg) => {
      cfg.modules.archive.enabled = false;
      cfg.modules.dailyDigest.personalRecap.enabled = false;
    });
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const knowledgeRaw = [
      "# 人工项目知识库 (KNOWLEDGE.md)",
      "",
      "## 全局背景",
      "- 统一口径：对外不承诺未评审排期",
      "",
      "## ALPHA",
      "- 别名：核心诊断平台",
      "- 固定口径：默认采用 ISO 13400",
      "",
      "## BETA",
      "- 仅 BETA 相关，不应混入 ALPHA 蒸馏",
      "",
    ].join("\n");
    fs.writeFileSync(cfgStore.paths.knowledgePath, knowledgeRaw, "utf8");

    const msgTime = "2026-12-31T10:00:00Z";
    const msgTimeMs = Date.parse(msgTime);
    storage.updateChatSyncCursor({
      chatId: "oc_alpha",
      chatName: "ALPHA Core",
      project: "ALPHA",
      lastMessageTime: msgTime,
      lastMessageTimeMs: msgTimeMs,
    });
    storage.upsertArchiveMessages([
      {
        messageId: "om_alpha_1",
        chatId: "oc_alpha",
        chatName: "ALPHA Core",
        project: "ALPHA",
        senderId: "ou_dev",
        senderName: "Bob",
        senderType: "user",
        msgType: "text",
        content: "ALPHA 今日已发布 v2.1 基线，原有超时阻塞已关闭",
        createTime: msgTime,
        createTimeMs: msgTimeMs,
        threadId: null,
        replyTo: null,
        appLink: "",
        isNoise: false,
      },
    ]);

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_1",
            identities: {
              user: { available: true, openId: "ou_me", userName: "Me" },
              bot: { available: true },
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, data: { message_id: "om_card_1" } }),
        stderr: "",
        timedOut: false,
      };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const archive = new ArchiveService(storage, lark, cfgStore);
    const digest = new DailyDigestService(storage, lark, cfgStore, archive);

    let capturedPrompt = "";
    const cognition = {
      hasStatelessGeneration: () => true,
      generateText: vi.fn(async () => ({ text: "" })),
      generateStructured: vi.fn(async ({ prompt }: { prompt: string }) => {
        capturedPrompt = prompt;
        return {
          patch: {
            currentBaseline: "v2.1 已发布",
            addRecentUpdates: [{ date: "2026-12-31", summary: "发布 v2.1 并关闭超时阻塞" }],
          },
          items: [{ text: "ALPHA 已发布 v2.1 基线，超时阻塞已关闭", highlighted: true }],
        } as never;
      }),
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
      createAndPrompt: vi.fn(async () => ({ sessionId: "unused" })),
    };

    const res = await digest.runDailyDigestCycle(cognition, { dateLabel: "2026-12-31" });
    expect(res.summary).toContain("projects=1");
    expect(capturedPrompt).toContain("KNOWLEDGE.md");
    expect(capturedPrompt).toContain("核心诊断平台");
    expect(capturedPrompt).toContain("对外不承诺未评审排期");
    expect(capturedPrompt).not.toContain("不应混入 ALPHA 蒸馏");
    expect(capturedPrompt).toContain("冲突裁决规则");

    // KNOWLEDGE.md must remain byte-for-byte untouched
    expect(fs.readFileSync(cfgStore.paths.knowledgePath, "utf8")).toBe(knowledgeRaw);
  });
});
