import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { CardActionRouter } from "../src/core/card-router.js";
import { LarkCliClient, type LarkCommandRunner } from "../src/core/lark-client.js";
import { MemoryFiles } from "../src/core/memory-files.js";
import { AssistantStorage } from "../src/core/storage.js";
import {
  extractCandidateGlossaryTerms,
  StyleReviewService,
} from "../src/modules/style-review/service.js";

describe("StyleReview module (sampling + one-click Feishu card apply closure)", () => {
  const tempDirs: string[] = [];
  const stores: AssistantStorage[] = [];

  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("extracts frequent new acronyms not yet in glossary", () => {
    const terms = extractCandidateGlossaryTerms(
      ["今天排查了 SOMEIP 路由", "SOMEIP 订阅超时，顺便看了下 UDS 和 SOMEIP"],
      { UDS: "Unified Diagnostic Services" },
    );
    expect(terms).toEqual([{ term: "SOMEIP", count: 3 }]);
  });

  it("applies style proposal directly into STYLE.md when user clicks Feishu card button", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-style-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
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
      return { code: 0, stdout: '{"ok":true,"data":{"message_id":"om_style_card"}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const styleReview = new StyleReviewService(storage, lark, cfgStore);
    const router = new CardActionRouter(storage, lark, { selfOpenId: "ou_me" });
    styleReview.registerCardHandlers(router);

    const { proposal } = await styleReview.saveAndPushProposal({
      summary: "新增 SOMEIP 术语与联系人偏好",
      changes: [
        {
          id: "chg_1",
          type: "glossary_upsert",
          key: "SOMEIP",
          value: "车载以太网面向服务通信协议",
          description: "补充 SOMEIP 缩写定义",
        },
        {
          id: "chg_2",
          type: "contact_preference_upsert",
          key: "张三",
          value: "技术排查直接给结论和 Gerrit 链接",
          description: "记录与张三的沟通偏好",
        },
        {
          id: "chg_3",
          type: "max_reply_sentences_update",
          value: 4,
          description: "将默认最大回复句数微调为 4 句",
        },
      ],
    });

    const callbackRes = await router.handleRawEvent({
      event_id: "evt_style_apply_1",
      operator_id: "ou_me",
      token: "tok_style",
      action_name: `style_apply__${proposal.proposalId}`,
      form_value: JSON.stringify({ chg_1: true, chg_2: false, chg_3: true }),
    });

    expect(callbackRes.ok).toBe(true);
    const resolvedProposal = storage.getStyleProposal(proposal.proposalId);
    expect(resolvedProposal?.status).toBe("applied");
    expect(JSON.parse(resolvedProposal?.statsJson ?? "{}").appliedChangeIds).toEqual([
      "chg_1",
      "chg_3",
    ]);
    const updatedCardJson = JSON.stringify(callbackRes.updatedCard);
    expect(updatedCardJson).toContain("✅ **[术语] SOMEIP**");
    expect(updatedCardJson).toContain("⏭️ <font color='grey'>[联系人偏好] 张三（未勾选跳过）</font>");
    expect(updatedCardJson).toContain("采纳 2/3 项");

    const updatedStyle = new MemoryFiles(cfgStore.paths).loadStyleProfile();
    expect(updatedStyle.glossary.SOMEIP).toBe("车载以太网面向服务通信协议");
    // chg_2 was unchecked -> MUST NOT be written
    expect(updatedStyle.contactPreferences["张三"]).toBeUndefined();
    expect(updatedStyle.maxReplySentences).toBe(4);
    expect(fs.existsSync(cfgStore.paths.configPath)).toBe(false);
  });

  it("filters manual_replied out of negative feedback and prunes stale project brief risks only when checked", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-brief-cleanup-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    // Seed a project brief with risks + active workstreams (one stale to prune, one active to keep)
    storage.upsertProjectBrief({
      project: "ALPHA",
      title: "ALPHA 诊断平台",
      payloadJson: JSON.stringify({
        summary: "车载诊断核心项目",
        currentBaseline: "v2.3",
        myFollowups: ["确认旧版本兼容窗口", "跟进压测结论"],
        activeWorkstreams: [
          { name: "旧版协议兼容迁移", status: "已完成", owner: "王工", detail: "已切换至新基线" },
          { name: "产线刷写稳定性优化", status: "进行中", owner: "赵工", detail: "持续压测中" },
        ],
        openRisksBlockers: [
          { title: "网关缓冲泄漏", severity: "高", owner: "王工", detail: "已合入修复" },
          { title: "产线刷写超时", severity: "中", owner: "赵工", detail: "持续观察" },
        ],
      }),
      lastDigestMessageTime: "2026-12-27T10:00:00Z",
    });

    // Seed STYLE.md with one obsolete rule and one rule to keep
    const seededMem = new MemoryFiles(cfgStore.paths);
    const seededProfile = seededMem.loadStyleProfile();
    seededProfile.replyRules = [
      "旧规则：所有群消息末尾都加收到谢谢",
      "不确定的排期先说确认后同步。",
    ];
    seededMem.saveStyleProfile(seededProfile);

    // Seed drafts: one manually replied (should NOT be counted as negative reject) + one real reject
    const dManual = storage.createDraft({
      messageId: "om_m1",
      chatId: "oc_1",
      chatType: "p2p",
      chatName: "Alice",
      senderId: "ou_a",
      senderName: "Alice",
      originalContent: "在吗",
      messageAppLink: "",
      analysis: "",
      suggestedTasks: [],
      replyText: "在的",
      replyInThread: false,
    });
    storage.markDraftRejected(dManual.draftId, "manual_replied");

    const dNoise = storage.createDraft({
      messageId: "om_n1",
      chatId: "oc_2",
      chatType: "group",
      chatName: "行政通知群",
      senderId: "ou_hr",
      senderName: "行政",
      originalContent: "下午茶到了",
      messageAppLink: "",
      analysis: "",
      suggestedTasks: [],
      replyText: "好的谢谢",
      replyInThread: false,
    });
    storage.markDraftRejected(dNoise.draftId, "noise");

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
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
        return { code: 0, stdout: JSON.stringify({ ok: true, data: { messages: [] } }), stderr: "", timedOut: false };
      }
      return { code: 0, stdout: '{"ok":true,"data":{"message_id":"om_cleanup_card"}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const styleReview = new StyleReviewService(storage, lark, cfgStore);

    // Seed a cross-month daily recap inside the lookback window (today & 3 days ago)
    const mem = new MemoryFiles(cfgStore.paths);
    const todayDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
    const threeDaysAgoDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(
      new Date(Date.now() - 3 * 24 * 3600 * 1000),
    );
    mem.upsertDailyRecap({
      dateLabel: threeDaysAgoDate,
      items: [{ topic: "网关修复", detail: "合入网关缓冲泄漏修复补丁" }],
    });
    mem.upsertDailyRecap({
      dateLabel: todayDate,
      items: [{ topic: "回归验证", detail: "确认缓冲泄漏问题已闭环" }],
    });

    // 1. Verify sample collection filters out manual_replied & collects project brief snapshots + recent daily recap
    const samples = await styleReview.collectStyleSamples({ days: 7, includeSamples: true });
    expect(samples.stats.draftRejects).toBe(1);
    expect(samples.draftFeedback?.rejects.map((r) => r.draftId)).toEqual([dNoise.draftId]);
    expect(samples.projectBriefSnapshots?.[0]?.project).toBe("ALPHA");
    expect(samples.projectBriefSnapshots?.[0]?.openRisks).toContain("网关缓冲泄漏");
    expect(samples.projectBriefSnapshots?.[0]?.activeWorkstreams.map((w) => w.name)).toContain(
      "旧版协议兼容迁移",
    );
    expect(samples.recentDailyExcerpt).toContain("合入网关缓冲泄漏修复补丁");
    expect(samples.recentDailyExcerpt).toContain("确认缓冲泄漏问题已闭环");

    // 2. Save & selectively apply STYLE.md ignore rule, reply_rule_remove, risk cleanup & workstream cleanup
    const { proposal } = await styleReview.saveAndPushProposal({
      summary: "每周风格与项目活文档整理",
      changes: [
        {
          id: "chg_1",
          type: "contact_preference_upsert",
          key: "王工",
          value: "网关组负责人，沟通直接给结论",
          description: "补充联系人偏好",
        },
        {
          id: "chg_2",
          type: "l0_ignore_rule_add",
          value: "行政通知群下午茶/接龙类消息",
          description: "从高频丢弃草稿提炼忽略规则",
        },
        {
          id: "chg_3",
          type: "project_brief_prune_risk",
          key: "ALPHA",
          value: "网关缓冲泄漏",
          description: "清理已合入修复的旧风险",
        },
        {
          id: "chg_4",
          type: "reply_rule_remove",
          value: "旧规则：所有群消息末尾都加收到谢谢",
          description: "移除与当前风格冲突的过时规则",
        },
        {
          id: "chg_5",
          type: "project_brief_prune_workstream",
          key: "ALPHA",
          value: "旧版协议兼容迁移",
          description: "清理已完成并合入基线的旧工作流",
        },
      ],
    });

    // Uncheck chg_1 to verify selective human approval
    const res = styleReview.applyProposal(proposal.proposalId, ["chg_2", "chg_3", "chg_4", "chg_5"]);
    expect(res.appliedCount).toBe(4);
    expect(res.skippedCount).toBe(1);

    const style = new MemoryFiles(cfgStore.paths).loadStyleProfile();
    expect(style.contactPreferences["王工"]).toBeUndefined();
    expect(style.replyRules).toContain("[L0跳过] 行政通知群下午茶/接龙类消息");
    expect(style.replyRules).not.toContain("旧规则：所有群消息末尾都加收到谢谢");
    expect(style.replyRules).toContain("不确定的排期先说确认后同步。");

    const briefAfter = JSON.parse(storage.getProjectBrief("ALPHA")!.payloadJson);
    expect(briefAfter.openRisksBlockers.map((r: { title: string }) => r.title)).toEqual([
      "产线刷写超时",
    ]);
    expect(briefAfter.activeWorkstreams.map((w: { name: string }) => w.name)).toEqual([
      "产线刷写稳定性优化",
    ]);
    const briefMd = fs.readFileSync(path.join(cfgStore.paths.projectsDir, "ALPHA.md"), "utf8");
    expect(briefMd).not.toContain("网关缓冲泄漏");
    expect(briefMd).toContain("产线刷写超时");
    expect(briefMd).not.toContain("旧版协议兼容迁移");
    expect(briefMd).toContain("产线刷写稳定性优化");
  });

  it("deduplicates change IDs on save and treats empty form_value on form submit as zero checked items", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-style-edge-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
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
      return { code: 0, stdout: '{"ok":true,"data":{"message_id":"om_style_edge"}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const styleReview = new StyleReviewService(storage, lark, cfgStore);
    const router = new CardActionRouter(storage, lark, { selfOpenId: "ou_me" });
    styleReview.registerCardHandlers(router);

    // Duplicate IDs from LLM must be auto-deduplicated so Card 2.0 form field names stay unique
    const { proposal } = await styleReview.saveAndPushProposal({
      summary: "重复 ID 去重与全不选测试",
      changes: [
        { id: "chg_1", type: "glossary_upsert", key: "DOIP", value: "诊断协议", description: "术语1" },
        { id: "chg_1", type: "glossary_upsert", key: "OTA", value: "空中升级", description: "术语2" },
      ],
    });
    const storedChanges = JSON.parse(proposal.changesJson) as Array<{ id: string }>;
    expect(new Set(storedChanges.map((c) => c.id)).size).toBe(2);

    // Submitting form with empty form_value (all boxes unchecked) must reject rather than apply all!
    const emptySubmitRes = await router.handleRawEvent({
      event_id: "evt_style_empty_form",
      operator_id: "ou_me",
      token: "tok_empty",
      action_name: `style_apply__${proposal.proposalId}`,
      form_value: JSON.stringify({}),
    });
    expect(emptySubmitRes.ok).toBe(true);
    expect(emptySubmitRes.action).toBe("style:reject");
    expect(storage.getStyleProposal(proposal.proposalId)?.status).toBe("rejected");
    const styleAfter = new MemoryFiles(cfgStore.paths).loadStyleProfile();
    expect(styleAfter.glossary.DOIP).toBeUndefined();
    expect(styleAfter.glossary.OTA).toBeUndefined();
  });
});
