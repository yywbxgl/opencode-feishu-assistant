import { describe, expect, it } from "vitest";
import {
  buildAssistantPermissions,
  buildAtAllNoticeCard,
  buildPendingApprovalCard,
  buildPersonalRecapCard,
  buildProjectEveningBriefCard,
  buildResolvedDraftCard,
  buildResolvedStyleProposalCard,
  buildStyleProposalCard,
  parseModelRef,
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

describe("Agents permissions, model parser & Card 2.0 strict validation", () => {
  it("builds open permissions by default and tightens cleanly when configured", () => {
    const open = buildAssistantPermissions({
      mode: "open",
      denyActions: [],
      allowedExternalDirectories: [],
      denyShellPatterns: [],
    });
    expect(open).toEqual([{ action: "*", resource: "*", effect: "allow" }]);

    const readonly = buildAssistantPermissions({
      mode: "readonly",
      denyActions: ["webfetch"],
      allowedExternalDirectories: ["/home/user/repos/*"],
      denyShellPatterns: ["git push *"],
    });
    expect(readonly).toContainEqual({ action: "edit", resource: "*", effect: "deny" });
    expect(readonly).toContainEqual({ action: "webfetch", resource: "*", effect: "deny" });
    expect(readonly).toContainEqual({
      action: "external_directory",
      resource: "/home/user/repos/*",
      effect: "allow",
    });
    expect(readonly).toContainEqual({ action: "shell", resource: "git push *", effect: "deny" });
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
      ["resolved_draft_sent", buildResolvedDraftCard({ ...SAMPLE_DRAFT, status: "sent" })],
      ["resolved_draft_rejected", buildResolvedDraftCard({ ...SAMPLE_DRAFT, status: "rejected" })],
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
          projectUpdates: [{ project: "ALPHA", summary: "完成基线联调", wikiUrl: "https://example/wiki" }],
          highlights: ["需关注 DoIP 超时回归"],
          wikiIndexUrl: "https://example/index",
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
          workItems: ["审查了 PR #101"],
          communicationItems: ["参加排期会"],
          archiveDocUrl: "https://example/daily",
        }),
      ],
      [
        "personal_recap_empty",
        buildPersonalRecapCard({
          dateLabel: "2026-12-26",
          workItems: [],
          communicationItems: [],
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
        "resolved_style_applied",
        buildResolvedStyleProposalCard({ ...SAMPLE_PROPOSAL, status: "applied" }),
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
