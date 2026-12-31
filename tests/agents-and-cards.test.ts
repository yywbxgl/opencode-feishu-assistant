import type { Plugin } from "@opencode/plugin";
import { describe, expect, it } from "vitest";
import {
  buildAtAllNoticeCard,
  buildPendingApprovalCard,
  buildPersonalRecapCard,
  buildProjectEveningBriefCard,
  buildResolvedDraftCard,
  buildResolvedStyleProposalCard,
  buildStyleProposalCard,
  ensureFeishuGuardrailPermissions,
  FEISHU_ASSISTANT_AGENT,
  FEISHU_ASSISTANT_DEFAULT_PERMISSIONS,
  parseModelRef,
  registerFeishuAgents,
  validateFeishuCard20,
} from "../src/index.js";

const SAMPLE_DRAFT = {
  draftId: "drf_test",
  messageId: "om_1",
  chatId: "oc_1",
  chatType: "group" as const,
  chatName: "Dev",
  senderId: "ou_1",
  senderName: "Alice",
  originalContent: "Please check PR",
  messageAppLink: "https://applink.feishu.cn/x",
  analysis: "Checked code",
  suggestedTasks: ["Review patchset"],
  replyText: "LGTM",
  initialReplyText: "LGTM",
  userEdited: false,
  rejectReason: "",
  replyInThread: false,
  status: "pending" as const,
  notifiedViaBot: false,
  botNotifyMessageId: null,
  sentMessageId: null,
  analysisSessionId: "ses_abc",
  isExternal: false,
  createdAt: "",
  updatedAt: "",
  sentAt: null,
};

const SAMPLE_PROPOSAL = {
  proposalId: "stp_1",
  status: "pending" as const,
  summary: "新增 2 条术语",
  changesJson: "[]",
  statsJson: "{}",
  botNotifyMessageId: null,
  createdAt: "",
  updatedAt: "",
  resolvedAt: null,
};

describe("Agent registration, model parser & Card 2.0 strict validation", () => {
  it("registers feishu-assistant with default lark-cli/lark-im ask guardrails without overriding user model or stricter deny rules", async () => {
    const existingModel = { providerID: "github-copilot", id: "gemini-4-neon", variant: "high" };
    // Simulate OpenCode's default base policy (`*/* -> allow`) + custom user rules
    const existingPermissions = [
      { action: "*", resource: "*", effect: "allow" as const },
      { action: "edit", resource: "*", effect: "deny" as const },
      { action: "shell", resource: "git push *", effect: "deny" as const },
    ];
    const draft: Record<string, unknown> = {
      id: FEISHU_ASSISTANT_AGENT,
      model: existingModel,
      permissions: existingPermissions,
    };

    const ctx = {
      agent: {
        transform: async (fn: (editor: unknown) => void) => {
          fn({
            update: (name: string, updater: (agent: Record<string, unknown>) => void) => {
              expect(name).toBe(FEISHU_ASSISTANT_AGENT);
              updater(draft);
            },
          });
        },
      },
    } as unknown as Plugin.Context;

    await registerFeishuAgents(ctx);

    expect(draft.mode).toBe("all");
    expect(typeof draft.description).toBe("string");
    expect(typeof draft.instructions).toBe("string");
    expect(draft.model).toBe(existingModel);
    expect(draft.permissions).toEqual([
      { action: "*", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "deny" },
      { action: "shell", resource: "git push *", effect: "deny" },
      ...FEISHU_ASSISTANT_DEFAULT_PERMISSIONS,
    ]);

    // Never downgrades stricter user `deny` rules to `ask`
    const strictDeny = ensureFeishuGuardrailPermissions([
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "deny" },
      { action: "skill", resource: "lark-im", effect: "deny" },
    ]);
    expect(strictDeny).toEqual([
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "deny" },
      { action: "skill", resource: "lark-im", effect: "deny" },
    ]);

    // Respects explicit user rule for the exact (action, resource) pair without duplicating
    const explicitUser = ensureFeishuGuardrailPermissions([
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "*lark-cli*", effect: "deny" },
      { action: "skill", resource: "lark-im", effect: "ask" },
    ]);
    expect(explicitUser).toEqual([
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "*lark-cli*", effect: "deny" },
      { action: "skill", resource: "lark-im", effect: "ask" },
    ]);
  });

  it("parses provider/model#variant strings accurately", () => {
    expect(parseModelRef("github-copilot/gemini-4-neon")).toEqual({
      providerID: "github-copilot",
      id: "gemini-4-neon",
    });
    expect(parseModelRef("anthropic/claude-sonnet-4#high")).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4",
      variant: "high",
    });
    expect(parseModelRef("")).toBeUndefined();
  });

  it("validates ALL 7 Card 2.0 templates across all branches with zero schema violations", () => {
    const cards: Array<[string, Record<string, unknown>]> = [
      ["pending_approval_internal", buildPendingApprovalCard({ ...SAMPLE_DRAFT, isExternal: false })],
      ["pending_approval_external", buildPendingApprovalCard({ ...SAMPLE_DRAFT, isExternal: true })],
      [
        "resolved_draft_sent",
        buildResolvedDraftCard({
          ...SAMPLE_DRAFT,
          status: "sent",
          userEdited: true,
          sentAt: "2026-12-26T06:30:00.000Z",
        }),
      ],
      ["resolved_draft_rejected", buildResolvedDraftCard({ ...SAMPLE_DRAFT, status: "rejected" })],
      [
        "resolved_draft_manual_replied",
        buildResolvedDraftCard({
          ...SAMPLE_DRAFT,
          status: "rejected",
          rejectReason: "manual_replied",
        }),
      ],
      [
        "at_all_notice",
        buildAtAllNoticeCard({
          chatName: "Core",
          senderName: "Mgr",
          createTime: "2026-12-26 10:00",
          content: "Meeting moved to 15:00",
          messageAppLink: "https://applink.feishu.cn/y",
        }),
      ],
      [
        "project_evening_brief",
        buildProjectEveningBriefCard({
          dateLabel: "2026-12-26",
          projectUpdates: [
            { project: "BETA", items: [{ text: "常规构建推进" }] },
            {
              project: "ALPHA",
              items: [
                { text: "测试环境完成冒烟验证" },
                { text: "完成基线联调并进入封板阶段", highlighted: true },
              ],
            },
          ],
          notices: ["同步提示：部分群拉取超时"],
        }),
      ],
      [
        "project_evening_brief_empty",
        buildProjectEveningBriefCard({
          dateLabel: "2026-12-26",
          projectUpdates: [],
          emptyNote: "今日暂无新增项目群实质讨论，项目活文档无需更新。",
        }),
      ],
      [
        "personal_recap",
        buildPersonalRecapCard({
          dateLabel: "2026-12-25",
          items: [
            { topic: "代码评审", detail: "审查了 PR #101 并同步评审意见" },
            { topic: "排期会", detail: "参加版本排期会（14:00–14:30）确认本周交付节点" },
          ],
        }),
      ],
      [
        "personal_recap_empty",
        buildPersonalRecapCard({
          dateLabel: "2026-12-26",
          items: [],
          emptyNote: "今日未检测到本人发送的工作消息或已结束会议，无需归档个人日报。",
        }),
      ],
      [
        "style_proposal",
        buildStyleProposalCard(SAMPLE_PROPOSAL, [
          {
            id: "chg_1",
            type: "glossary_upsert",
            key: "DoIP",
            value: "基于 IP 的汽车诊断协议（ISO 13400）",
            description: "新增 DoIP 术语",
            evidence: "本周出现 5 次完整上下文依据，绝不截断展示。",
          },
          {
            id: "chg_2",
            type: "l0_ignore_rule_add",
            value: "群内同时 @ 多人的例行提醒无需生成收到草稿",
            description: "新增 L0 忽略规则",
            evidence: "对应丢弃草稿 drf_2b3eeb80。",
          },
        ]),
      ],
      [
        "style_proposal_with_brief_cleanup",
        buildStyleProposalCard(SAMPLE_PROPOSAL, [
          {
            id: "chg_1",
            type: "contact_preference_upsert",
            key: "王工",
            value: "网关组接口人，直接给结论",
            description: "补充联系人偏好",
          },
          {
            id: "chg_2",
            type: "project_brief_prune_risk",
            key: "ALPHA",
            value: "网关缓冲泄漏",
            description: "清理已修复的旧风险",
          },
          {
            id: "chg_3",
            type: "reply_rule_remove",
            value: "过时的旧回复规则",
            description: "清理冗余规则",
          },
          {
            id: "chg_4",
            type: "project_brief_prune_workstream",
            key: "ALPHA",
            value: "旧版协议兼容迁移",
            description: "清理已完成的旧工作流",
          },
        ]),
      ],
      [
        "resolved_style_applied",
        buildResolvedStyleProposalCard({ ...SAMPLE_PROPOSAL, status: "applied" }),
      ],
      [
        "resolved_style_applied_with_items",
        buildResolvedStyleProposalCard(
          {
            ...SAMPLE_PROPOSAL,
            status: "applied",
            changesJson: JSON.stringify([
              {
                id: "chg_1",
                type: "glossary_upsert",
                key: "DoIP",
                value: "基于 IP 的汽车诊断协议（ISO 13400）",
                description: "新增 DoIP 术语",
                evidence: "本周出现 5 次完整上下文依据。",
              },
              {
                id: "chg_2",
                type: "l0_ignore_rule_add",
                value: "群内同时 @ 多人的例行提醒无需生成收到草稿",
                description: "新增 L0 忽略规则",
                evidence: "对应丢弃草稿 drf_2b3eeb80。",
              },
            ]),
            statsJson: JSON.stringify({ appliedChangeIds: ["chg_1"] }),
            resolvedAt: "2026-12-26T08:15:00.000Z",
          },
        ),
      ],
      [
        "resolved_style_rejected",
        buildResolvedStyleProposalCard({ ...SAMPLE_PROPOSAL, status: "rejected" }),
      ],
    ];

    for (const [name, card] of cards) {
      expect(validateFeishuCard20(card), `Card ${name} failed schema validation`).toEqual([]);
      expect((card.config as Record<string, unknown>).width_mode).toBe("fill");
    }
  });

  it("preserves full context in resolved draft cards with green/grey header, read-only reply block, disabled status button & active jump link", () => {
    const sentCard = buildResolvedDraftCard({
      ...SAMPLE_DRAFT,
      status: "sent",
      userEdited: true,
      replyText: "已复核，合入吧。",
      sentAt: "2026-12-26T06:30:00.000Z",
    });
    const sentJson = JSON.stringify(sentCard);
    expect((sentCard.header as Record<string, unknown>).template).toBe("green");
    expect(sentJson).toContain("原消息内容");
    expect(sentJson).toContain("Please check PR");
    expect(sentJson).toContain("任务分析");
    expect(sentJson).toContain("Review patchset");
    expect(sentJson).toContain("green-50");
    expect(sentJson).toContain("已人工微调");
    expect(sentJson).toContain("已复核，合入吧。");
    expect(sentJson).toContain("drf_test");
    expect(sentJson).toContain("ses_abc");

    const elements = (sentCard.body as { elements: Record<string, unknown>[] }).elements;
    expect(elements.some((el) => el.tag === "form" || el.tag === "input")).toBe(false);
    const statusBtn = elements.find((el) => el.tag === "button" && el.disabled === true);
    expect(statusBtn).toBeDefined();
    expect(JSON.stringify(statusBtn)).toContain("已回复");
    const linkBtn = elements.find(
      (el) =>
        el.tag === "button" &&
        !el.disabled &&
        JSON.stringify(el.behaviors ?? []).includes("https://applink.feishu.cn/x"),
    );
    expect(linkBtn).toBeDefined();

    const rejectedCard = buildResolvedDraftCard({ ...SAMPLE_DRAFT, status: "rejected" });
    expect((rejectedCard.header as Record<string, unknown>).template).toBe("grey");
    expect(JSON.stringify(rejectedCard)).toContain("原拟定回复");
    expect(JSON.stringify(rejectedCard)).toContain("已丢弃草稿");
  });

  it("preserves all style changes, ✅/⏭️ statuses, evidence panel & disabled button in resolved style proposal cards", () => {
    const changes = [
      {
        id: "chg_1",
        type: "glossary_upsert",
        key: "DoIP",
        value: "基于 IP 的汽车诊断协议（ISO 13400）",
        description: "新增 DoIP 术语",
        evidence: "本周出现 5 次完整上下文依据。",
      },
      {
        id: "chg_2",
        type: "reply_rule_add",
        value: "排查结论优先给出复现步骤",
        description: "新增回复规则",
        evidence: "对应历史回复样本。",
      },
    ];
    const resolvedCard = buildResolvedStyleProposalCard({
      ...SAMPLE_PROPOSAL,
      status: "applied",
      changesJson: JSON.stringify(changes),
      statsJson: JSON.stringify({ appliedChangeIds: ["chg_1"] }),
      resolvedAt: "2026-12-26T08:15:00.000Z",
    });

    expect(validateFeishuCard20(resolvedCard)).toEqual([]);
    const header = resolvedCard.header as Record<string, unknown>;
    expect(header.template).toBe("green");
    expect(JSON.stringify(header.text_tag_list)).toContain("已采纳 · 1/2项");

    const elements = (resolvedCard.body as { elements: Record<string, unknown>[] }).elements;
    expect(elements.some((el) => el.tag === "form" || el.tag === "checker")).toBe(false);
    const json = JSON.stringify(resolvedCard);
    expect(json).toContain("✅ **[术语] DoIP**");
    expect(json).toContain("已写入：`DoIP` → 基于 IP 的汽车诊断协议（ISO 13400）");
    expect(json).toContain("⏭️ <font color='grey'>[回复规则] 新增回复规则（未勾选跳过）</font>");
    expect(json).toContain("原建议：排查结论优先给出复现步骤");
    expect(json).toContain("查看全部完整样本依据（2 条，点击展开）");
    const statusBtn = elements.find((el) => el.tag === "button" && el.disabled === true);
    expect(statusBtn).toBeDefined();
    expect(JSON.stringify(statusBtn)).toContain("采纳 1/2 项");

    const prunePending = buildStyleProposalCard(SAMPLE_PROPOSAL, [
      {
        id: "chg_rm_1",
        type: "reply_rule_remove",
        value: "旧回复规则",
        description: "移除过时规则",
      },
      {
        id: "chg_ws_1",
        type: "project_brief_prune_workstream",
        key: "ALPHA",
        value: "旧版迁移",
        description: "清理已结项工作流",
      },
    ]);
    expect(validateFeishuCard20(prunePending)).toEqual([]);
    const prunePendingJson = JSON.stringify(prunePending);
    expect(prunePendingJson).toContain("个人回复风格与活文档整理提案");
    expect(prunePendingJson).toContain("拟清理：旧回复规则");
    expect(prunePendingJson).toContain("拟清理：`ALPHA` → 旧版迁移");

    const pruneResolved = buildResolvedStyleProposalCard({
      ...SAMPLE_PROPOSAL,
      status: "applied",
      changesJson: JSON.stringify([
        {
          id: "chg_ws_1",
          type: "project_brief_prune_workstream",
          key: "ALPHA",
          value: "旧版迁移",
          description: "清理已结项工作流",
        },
      ]),
      statsJson: JSON.stringify({ appliedChangeIds: ["chg_ws_1"] }),
    });
    expect(validateFeishuCard20(pruneResolved)).toEqual([]);
    expect(JSON.stringify(pruneResolved)).toContain("已清理：`ALPHA` → 旧版迁移");
  });

  it("truncates oversized analysis and style evidence so Card 2.0 payloads stay well under Feishu 30KB limit", () => {
    const hugeDraftCard = buildPendingApprovalCard({
      ...SAMPLE_DRAFT,
      analysis: "超长分析内容。".repeat(3000),
      suggestedTasks: Array.from({ length: 20 }, (_, i) => `任务 ${i}: ${"细".repeat(400)}`),
    });
    expect(validateFeishuCard20(hugeDraftCard)).toEqual([]);

    const hugeStyleCard = buildStyleProposalCard(
      SAMPLE_PROPOSAL,
      Array.from({ length: 6 }, (_, i) => ({
        id: `chg_${i + 1}`,
        type: "glossary_upsert",
        key: `TERM_${i + 1}`,
        value: "定义说明",
        description: "补充术语",
        evidence: "完整历史上下文依据。".repeat(800),
      })),
    );
    expect(validateFeishuCard20(hugeStyleCard)).toEqual([]);
  });

  it("renders flat per-project bulleted project evening brief and unified personal recap cards", () => {
    const projectCard = buildProjectEveningBriefCard({
      dateLabel: "2026-12-28",
      projectUpdates: [
        { project: "BETA", items: [{ text: "测试环境常规回归中" }] },
        {
          project: "ALPHA",
          items: [
            { text: "补充提交压测日志" },
            { text: "已完成 v2.0 联调并进入封板", highlighted: true },
          ],
        },
      ],
      notices: ["同步提示：1 个群超时"],
    });
    expect(validateFeishuCard20(projectCard)).toEqual([]);
    expect(JSON.stringify(projectCard.header)).toContain("共 2 个项目 · 1 项重点");
    const projectBody = projectCard.body as { elements: Record<string, unknown>[] };
    expect(projectBody.elements.some((e) => e.tag === "column_set")).toBe(false);
    // Project with highlighted item is placed first, separated by hr from next project
    const firstProjMd = String(projectBody.elements[0]?.content ?? "");
    const secondProjMd = String(projectBody.elements[2]?.content ?? "");
    expect(firstProjMd.startsWith("**ALPHA**\n")).toBe(true);
    expect(projectBody.elements[1]?.tag).toBe("hr");
    expect(secondProjMd.startsWith("**BETA**\n")).toBe(true);
    // Highlighted bullet sorts first within ALPHA with inline orange tag
    expect(firstProjMd.indexOf("[重点]")).toBeLessThan(firstProjMd.indexOf("补充提交压测日志"));
    expect(firstProjMd).toContain("- <font color='orange'>**[重点]**</font> 已完成 v2.0 联调并进入封板");
    expect(firstProjMd).toContain("\n- 补充提交压测日志");
    expect(JSON.stringify(projectCard)).not.toContain("今日重点关注");
    // Operational notice is separated into grey notation footer
    expect(JSON.stringify(projectBody.elements.at(-1))).toContain("同步提示：1 个群超时");
    expect(projectBody.elements.at(-1)?.text_size).toBe("notation");

    const personalCard = buildPersonalRecapCard({
      dateLabel: "2026-12-28",
      items: [
        { topic: "协议联调", detail: "与测试组排查接口字段问题并在评审会（14:00–14:30）确认兼容方案" },
        { topic: "周例会", detail: "参加部门例会（10:00–10:30）同步本周进展" },
      ],
    });
    expect(validateFeishuCard20(personalCard)).toEqual([]);
    expect(JSON.stringify(personalCard.header)).toContain("共 2 项工作与沟通记录");
    const personalBody = personalCard.body as { elements: Record<string, unknown>[] };
    expect(personalBody.elements).toHaveLength(1);
    const personalMd = String(personalBody.elements[0]?.content ?? "");
    expect(personalMd).toContain("- **协议联调**：与测试组排查接口字段问题并在评审会（14:00–14:30）确认兼容方案");
    expect(personalMd).not.toContain("今天做了什么");
    expect(personalMd).not.toContain("**沟通**");
  });

  it("rejects malformed Card 2.0 structures (column_set.elements & behaviors on form submit button)", () => {
    const bad = {
      schema: "2.0",
      body: {
        elements: [
          { tag: "column_set", elements: [] },
          {
            tag: "form",
            elements: [
              {
                tag: "button",
                form_action_type: "submit",
                behaviors: [{ type: "callback", value: {} }],
              },
            ],
          },
        ],
      },
    };
    const errs = validateFeishuCard20(bad);
    expect(errs.some((e) => e.includes("forbidden property 'elements'"))).toBe(true);
    expect(errs.some((e) => e.includes("must NOT define 'behaviors'"))).toBe(true);
  });
});
