import { formatPersonalRecapItem, type PersonalRecapItem } from "./memory-files.js";
import type { DraftRecord, StyleProposalRecord } from "./storage.js";

function truncate(text: string, limit: number): string {
  const cleaned = text.trim();
  return cleaned.length <= limit ? cleaned : `${cleaned.slice(0, limit)}...`;
}

function cleanFeishuHtml(text: string): string {
  return text
    .trim()
    .replace(/<\/p>\s*<p>/gi, "\n\n")
    .replace(/<\/?p>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .trim();
}

function baseCardConfig(summaryText: string): Record<string, unknown> {
  return {
    update_multi: true,
    width_mode: "fill",
    enable_forward: false,
    summary: { content: summaryText },
  };
}

function chatLabel(draft: DraftRecord): string {
  if (draft.chatType === "p2p") return `单聊 · ${draft.senderName}`;
  return `群聊 · ${draft.chatName || draft.chatId}（${draft.senderName}）`;
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function buildDraftHeaderMeta(draft: DraftRecord): {
  label: string;
  title: string;
  subtitle: string;
} {
  const label = chatLabel(draft);
  const title =
    draft.chatType === "p2p" ? `${draft.senderName} 发来私聊` : `${draft.senderName} @了你`;
  const subtitle =
    draft.chatType === "p2p" ? "单聊消息" : `群聊 · ${draft.chatName || draft.chatId}`;
  return { label, title, subtitle };
}

function buildDraftContextElements(draft: DraftRecord): Record<string, unknown>[] {
  const origExcerpt = truncate(cleanFeishuHtml(draft.originalContent), 280);
  const analysisExcerpt = truncate(draft.analysis.trim(), 1800);
  const taskLines =
    draft.suggestedTasks.length > 0
      ? `\n\n**识别事项**\n${draft.suggestedTasks.slice(0, 10).map((t) => `- ${truncate(t, 200)}`).join("\n")}`
      : "";

  return [
    {
      tag: "column_set",
      flex_mode: "none",
      background_style: "grey-50",
      margin: "0px 0px 12px 0px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          padding: "10px 12px",
          vertical_spacing: "4px",
          elements: [
            {
              tag: "markdown",
              content: `**原消息内容**\n${origExcerpt}`,
              text_size: "normal",
              margin: "0px",
            },
          ],
        },
      ],
    },
    {
      tag: "column_set",
      flex_mode: "none",
      background_style: "blue-50",
      margin: "0px 0px 12px 0px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          padding: "10px 12px",
          vertical_spacing: "4px",
          elements: [
            {
              tag: "markdown",
              content: `**任务分析**\n${analysisExcerpt}${taskLines}`,
              text_size: "normal",
              margin: "0px",
            },
          ],
        },
      ],
    },
  ];
}

function buildDraftFooterElement(draft: DraftRecord): Record<string, unknown> {
  const footerParts = [`草稿 ${draft.draftId}`];
  if (draft.analysisSessionId) {
    footerParts.push(`Session: ${draft.analysisSessionId}`);
  }
  return {
    tag: "markdown",
    content: `<font color='grey'>${footerParts.join(" · ")}</font>`,
    text_size: "notation",
    margin: "0px",
  };
}

export function buildPendingApprovalCard(draft: DraftRecord): Record<string, unknown> {
  const { label, title, subtitle } = buildDraftHeaderMeta(draft);
  const elements: Record<string, unknown>[] = buildDraftContextElements(draft);

  const sendButton: Record<string, unknown> = draft.isExternal
    ? {
        tag: "button",
        name: `send__${draft.draftId}`,
        text: { tag: "plain_text", content: "外部会话仅支持复制手发" },
        type: "default",
        width: "fill",
        form_action_type: "submit",
        disabled: true,
        margin: "0px",
      }
    : {
        tag: "button",
        name: `send__${draft.draftId}`,
        text: { tag: "plain_text", content: "确认发送（个人账号）" },
        type: "primary_filled",
        width: "fill",
        form_action_type: "submit",
        confirm: {
          title: { tag: "plain_text", content: "确认以个人飞书账号发送？" },
          text: {
            tag: "plain_text",
            content: `将直接以你的个人账号回复「${label}」，发出后对方立即可见。`,
          },
        },
        margin: "0px",
      };

  elements.push({
    tag: "form",
    name: `form_${draft.draftId}`,
    direction: "vertical",
    vertical_spacing: "8px",
    margin: "0px 0px 12px 0px",
    elements: [
      {
        tag: "input",
        name: "reply_text",
        input_type: "multiline_text",
        rows: 3,
        max_length: 1000,
        required: true,
        width: "fill",
        label: { tag: "plain_text", content: "拟定回复（可直接编辑后再发出）" },
        placeholder: { tag: "plain_text", content: "输入最终要以个人账号发送的回复正文" },
        default_value: draft.replyText.slice(0, 1000),
        margin: "0px",
      },
      sendButton,
    ],
  });

  const actionColumns: Record<string, unknown>[] = [
    {
      tag: "column",
      width: "weighted",
      weight: 1,
      elements: [
        {
          tag: "button",
          name: `reject__${draft.draftId}`,
          text: { tag: "plain_text", content: "丢弃草稿" },
          type: "danger",
          width: "fill",
          behaviors: [
            {
              type: "callback",
              value: { action: "draft:reject", draft_id: draft.draftId },
            },
          ],
          margin: "0px",
        },
      ],
    },
  ];

  if (draft.messageAppLink) {
    actionColumns.push({
      tag: "column",
      width: "weighted",
      weight: 1,
      elements: [
        {
          tag: "button",
          text: { tag: "plain_text", content: "定位原消息" },
          type: "default",
          width: "fill",
          behaviors: [{ type: "open_url", default_url: draft.messageAppLink }],
          margin: "0px",
        },
      ],
    });
  }

  elements.push({
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "8px",
    margin: "0px 0px 8px 0px",
    columns: actionColumns,
  });

  elements.push(buildDraftFooterElement(draft));

  return {
    schema: "2.0",
    config: baseCardConfig(`[待审批] ${title}`),
    header: {
      template: draft.isExternal ? "orange" : "blue",
      title: { tag: "plain_text", content: title },
      subtitle: { tag: "plain_text", content: subtitle },
      text_tag_list: [
        {
          tag: "text_tag",
          text: { tag: "plain_text", content: draft.isExternal ? "外部会话" : "待确认" },
          color: draft.isExternal ? "orange" : "blue",
        },
      ],
    },
    body: {
      direction: "vertical",
      padding: "12px",
      elements,
    },
  };
}

export function buildResolvedDraftCard(
  draft: DraftRecord,
  resultNote?: string,
): Record<string, unknown> {
  const isSent = draft.status === "sent";
  const isManualReplied = !isSent && draft.rejectReason === "manual_replied";
  const tagText = isSent ? "已发送" : isManualReplied ? "已手动回复" : "已丢弃";
  const template = isSent ? "green" : "grey";
  const { title, subtitle } = buildDraftHeaderMeta(draft);
  const replyBody = truncate(draft.replyText, 2000) || "(空回复)";
  const sentTime = formatShortTime(draft.sentAt);

  const elements: Record<string, unknown>[] = buildDraftContextElements(draft);

  const replyHeading = isSent
    ? draft.userEdited
      ? "**已发送回复** <font color='grey'>（已人工微调）</font>"
      : "**已发送回复**"
    : isManualReplied
      ? "**原拟定回复** <font color='grey'>（你已在原会话手动回复，草稿已自动作废）</font>"
      : "**原拟定回复** <font color='grey'>（已丢弃，未对外发送）</font>";

  elements.push({
    tag: "column_set",
    flex_mode: "none",
    background_style: isSent ? "green-50" : "grey-50",
    margin: "0px 0px 12px 0px",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        padding: "10px 12px",
        vertical_spacing: "4px",
        elements: [
          {
            tag: "markdown",
            content: `${replyHeading}\n${replyBody}`,
            text_size: "normal",
            margin: "0px",
          },
        ],
      },
    ],
  });

  const statusButtonLabel = isSent
    ? sentTime
      ? `✓ 已回复（个人账号 · ${sentTime}）`
      : "✓ 已回复（个人账号）"
    : isManualReplied
      ? "✓ 已在原会话手动回复（草稿自动作废）"
      : "已丢弃草稿（未对外发送）";

  elements.push({
    tag: "button",
    text: { tag: "plain_text", content: statusButtonLabel },
    type: "default",
    width: "fill",
    disabled: true,
    margin: draft.messageAppLink ? "0px 0px 8px 0px" : "0px 0px 10px 0px",
  });

  if (draft.messageAppLink) {
    elements.push({
      tag: "button",
      text: { tag: "plain_text", content: "定位原消息" },
      type: "default",
      width: "fill",
      behaviors: [{ type: "open_url", default_url: draft.messageAppLink }],
      margin: "0px 0px 8px 0px",
    });
  }

  if (resultNote?.trim()) {
    elements.push({
      tag: "markdown",
      content: `<font color='grey'>${resultNote.trim()}</font>`,
      text_size: "notation",
      margin: "0px 0px 4px 0px",
    });
  }

  elements.push(buildDraftFooterElement(draft));

  return {
    schema: "2.0",
    config: baseCardConfig(`[${tagText}] ${title}`),
    header: {
      template,
      title: { tag: "plain_text", content: title },
      subtitle: { tag: "plain_text", content: subtitle },
      text_tag_list: [
        {
          tag: "text_tag",
          text: { tag: "plain_text", content: tagText },
          color: isSent ? "green" : "neutral",
        },
      ],
    },
    body: {
      direction: "vertical",
      padding: "12px",
      elements,
    },
  };
}

export function buildAtAllNoticeCard(params: {
  chatName: string;
  senderName: string;
  createTime: string;
  content: string;
  messageAppLink?: string;
  label?: string;
}): Record<string, unknown> {
  const label = params.label || "群公告 · @所有人";
  const cleaned = truncate(cleanFeishuHtml(params.content), 1000);
  const elements: Record<string, unknown>[] = [
    {
      tag: "markdown",
      content: `**发送人**：${params.senderName}${params.createTime ? ` · ${params.createTime}` : ""}`,
      text_size: "notation",
      margin: "0px 0px 8px 0px",
    },
    {
      tag: "column_set",
      flex_mode: "none",
      background_style: "grey-50",
      margin: "0px 0px 10px 0px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          padding: "10px 12px",
          elements: [
            {
              tag: "markdown",
              content: cleaned || "(空消息)",
              text_size: "normal",
              margin: "0px",
            },
          ],
        },
      ],
    },
  ];

  if (params.messageAppLink) {
    elements.push({
      tag: "button",
      text: { tag: "plain_text", content: "定位原消息" },
      type: "default",
      width: "fill",
      behaviors: [{ type: "open_url", default_url: params.messageAppLink }],
      margin: "0px",
    });
  }

  return {
    schema: "2.0",
    config: baseCardConfig(`[${label}] ${params.chatName || params.senderName}`),
    header: {
      template: "orange",
      title: { tag: "plain_text", content: params.chatName || "群聊通知" },
      subtitle: { tag: "plain_text", content: `${params.senderName} @所有人` },
      text_tag_list: [
        {
          tag: "text_tag",
          text: { tag: "plain_text", content: label },
          color: "orange",
        },
      ],
    },
    body: {
      direction: "vertical",
      padding: "12px",
      elements,
    },
  };
}

export interface ProjectEveningItem {
  text: string;
  /** True when this specific item is a notable milestone, key decision, major change, or critical blocker */
  highlighted?: boolean;
}

export interface ProjectEveningUpdate {
  project: string;
  items: ProjectEveningItem[];
}

export function buildProjectEveningBriefCard(params: {
  dateLabel: string;
  projectUpdates: ProjectEveningUpdate[];
  notices?: string[];
  emptyNote?: string;
}): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [];
  const cleanUpdates = params.projectUpdates
    .map((entry) => {
      const cleanedItems = entry.items
        .map((item) => ({
          text: item.text.replace(/\r?\n+/g, " ").trim(),
          highlighted: Boolean(item.highlighted),
        }))
        .filter((item) => item.text.length > 0);
      // Sort highlighted items first within each project
      const orderedItems = [
        ...cleanedItems.filter((i) => i.highlighted),
        ...cleanedItems.filter((i) => !i.highlighted),
      ];
      return {
        project: entry.project.trim(),
        items: orderedItems,
        hasHighlight: orderedItems.some((i) => i.highlighted),
      };
    })
    .filter((entry) => entry.project.length > 0 && entry.items.length > 0);
  const cleanNotices = (params.notices ?? []).map((n) => n.trim()).filter(Boolean);

  // Uniform flat layout across all projects, sorting projects with highlighted items first
  const orderedUpdates = [
    ...cleanUpdates.filter((u) => u.hasHighlight),
    ...cleanUpdates.filter((u) => !u.hasHighlight),
  ];
  const highlightedCount = orderedUpdates.reduce(
    (sum, u) => sum + u.items.filter((i) => i.highlighted).length,
    0,
  );

  if (orderedUpdates.length > 0) {
    orderedUpdates.forEach((entry, idx) => {
      const itemLines = entry.items.map((item) =>
        item.highlighted
          ? `- <font color='orange'>**[重点]**</font> ${item.text}`
          : `- ${item.text}`,
      );
      elements.push({
        tag: "markdown",
        content: `**${entry.project}**\n${itemLines.join("\n")}`,
        text_size: "normal",
        margin: "0px",
      });
      if (idx < orderedUpdates.length - 1) {
        elements.push({ tag: "hr", margin: "8px 0px" });
      }
    });
  } else {
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      background_style: "grey-50",
      margin: "0px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          padding: "10px 12px",
          elements: [
            {
              tag: "markdown",
              content:
                params.emptyNote?.trim() ||
                "今日暂无新增项目群实质讨论，项目活文档无需更新。",
              text_size: "normal",
              margin: "0px",
            },
          ],
        },
      ],
    });
  }

  if (cleanNotices.length > 0) {
    if (orderedUpdates.length > 0) {
      elements.push({ tag: "hr", margin: "8px 0px" });
    }
    elements.push({
      tag: "markdown",
      content: `<font color='grey'>⚠️ ${cleanNotices.join("；")}</font>`,
      text_size: "notation",
      margin: orderedUpdates.length > 0 ? "0px" : "8px 0px 0px 0px",
    });
  }

  const subtitle =
    orderedUpdates.length === 0
      ? "今日暂无新增项目群实质讨论"
      : highlightedCount > 0
        ? `共 ${orderedUpdates.length} 个项目 · ${highlightedCount} 项重点`
        : `共 ${orderedUpdates.length} 个项目有动态`;

  return {
    schema: "2.0",
    config: baseCardConfig(`[项目晚报] ${params.dateLabel}`),
    header: {
      template: "indigo",
      title: { tag: "plain_text", content: `项目进展晚报 · ${params.dateLabel}` },
      subtitle: { tag: "plain_text", content: subtitle },
      text_tag_list: [
        {
          tag: "text_tag",
          text: { tag: "plain_text", content: "项目晚报" },
          color: "indigo",
        },
      ],
    },
    body: {
      direction: "vertical",
      padding: "12px",
      elements,
    },
  };
}

export function buildPersonalRecapCard(params: {
  dateLabel: string;
  items: PersonalRecapItem[];
  emptyNote?: string;
}): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [];
  const formattedLines = params.items.map(formatPersonalRecapItem).filter(Boolean);

  if (formattedLines.length > 0) {
    elements.push({
      tag: "markdown",
      content: formattedLines.map((line) => `- ${line}`).join("\n"),
      text_size: "normal",
      margin: "0px",
    });
  } else {
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      background_style: "grey-50",
      margin: "0px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          padding: "10px 12px",
          elements: [
            {
              tag: "markdown",
              content:
                params.emptyNote?.trim() ||
                "今日未检测到本人发送的工作消息或已结束会议，无需归档个人日报。",
              text_size: "normal",
              margin: "0px",
            },
          ],
        },
      ],
    });
  }

  const subtitle =
    formattedLines.length === 0
      ? "今日未检测到工作消息或已结束会议"
      : `共 ${formattedLines.length} 项工作与沟通记录`;

  return {
    schema: "2.0",
    config: baseCardConfig(`[个人晚报] ${params.dateLabel}`),
    header: {
      template: "turquoise",
      title: { tag: "plain_text", content: `个人工作回顾 · ${params.dateLabel}` },
      subtitle: { tag: "plain_text", content: subtitle },
      text_tag_list: [
        {
          tag: "text_tag",
          text: { tag: "plain_text", content: "个人晚报" },
          color: "turquoise",
        },
      ],
    },
    body: {
      direction: "vertical",
      padding: "12px",
      elements,
    },
  };
}

export interface StyleProposalCardChange {
  id: string;
  type: string;
  key?: string;
  value?: string | number;
  description: string;
  evidence?: string;
}

const STYLE_TYPE_LABELS: Record<string, string> = {
  glossary_upsert: "术语",
  contact_preference_upsert: "联系人偏好",
  reply_rule_add: "回复规则",
  reply_rule_remove: "清理回复规则",
  l0_ignore_rule_add: "L0忽略规则",
  tone_update: "整体语气",
  max_reply_sentences_update: "最大句数",
  project_brief_prune_risk: "项目活文档清理",
  project_brief_prune_workstream: "清理项目工作流",
};

const PRUNE_STYLE_TYPES = new Set([
  "reply_rule_remove",
  "project_brief_prune_risk",
  "project_brief_prune_workstream",
]);

const BRIEF_CLEANUP_TYPES = new Set([
  "project_brief_prune_risk",
  "project_brief_prune_workstream",
]);

function formatStyleChangeTitlePlain(c: StyleProposalCardChange): string {
  const typeLabel = STYLE_TYPE_LABELS[c.type] ?? c.type;
  if (c.key) {
    return `[${typeLabel}] ${c.key}`;
  }
  return `[${typeLabel}] ${truncate(c.description, 42)}`;
}

function formatStyleChangeTitle(c: StyleProposalCardChange): string {
  return `**${formatStyleChangeTitlePlain(c)}**`;
}

function formatStyleChangeBody(
  c: StyleProposalCardChange,
  prefix = "拟写入",
  useCodeKey = true,
): string {
  const effectivePrefix = PRUNE_STYLE_TYPES.has(c.type)
    ? prefix === "拟写入"
      ? "拟清理"
      : prefix === "已写入"
        ? "已清理"
        : prefix
    : prefix;
  if (c.value !== undefined && String(c.value).trim() !== "") {
    const valStr = String(c.value).trim();
    if (c.key) {
      const keyDisplay = useCodeKey ? `\`${c.key}\`` : c.key;
      return `${effectivePrefix}：${keyDisplay} → ${valStr}`;
    }
    return `${effectivePrefix}：${valStr}`;
  }
  return c.description;
}

function buildStyleEvidencePanel(changes: StyleProposalCardChange[]): Record<string, unknown> | null {
  const evidenced = changes.filter((c) => c.evidence && c.evidence.trim().length > 0);
  if (evidenced.length === 0) return null;

  const evidenceMd = truncate(
    evidenced
      .map((c) => {
        const label = STYLE_TYPE_LABELS[c.type] ?? c.type;
        const head = c.key ? `[${label}] ${c.key}` : `[${label}] ${c.id}`;
        return `**${head}**\n${truncate(c.evidence!, 600)}`;
      })
      .join("\n\n"),
    4000,
  );

  return {
    tag: "collapsible_panel",
    expanded: false,
    padding: "8px 10px",
    margin: "0px 0px 10px 0px",
    border: { color: "grey", corner_radius: "6px" },
    header: {
      title: {
        tag: "plain_text",
        content: `查看全部完整样本依据（${evidenced.length} 条，点击展开）`,
      },
      icon: {
        tag: "standard_icon",
        token: "down-small-ccm_outlined",
        size: "16px 16px",
      },
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    elements: [
      {
        tag: "markdown",
        content: evidenceMd,
        text_size: "notation",
        margin: "0px",
      },
    ],
  };
}

function parseStyleChangesJson(changesJson: string): StyleProposalCardChange[] {
  try {
    const parsed = JSON.parse(changesJson);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => ({
        id: String(item.id ?? ""),
        type: String(item.type ?? ""),
        key: typeof item.key === "string" ? item.key : undefined,
        value:
          typeof item.value === "string" || typeof item.value === "number"
            ? item.value
            : undefined,
        description: String(item.description ?? ""),
        evidence: typeof item.evidence === "string" ? item.evidence : undefined,
      }))
      .filter((item) => item.id.length > 0 && item.type.length > 0);
  } catch {
    return [];
  }
}

function parseAppliedChangeIdsFromStats(statsJson: string): string[] | null {
  try {
    const parsed = JSON.parse(statsJson);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as Record<string, unknown>).appliedChangeIds)
    ) {
      return ((parsed as Record<string, unknown>).appliedChangeIds as unknown[]).map(String);
    }
  } catch {
    // ignore malformed statsJson
  }
  return null;
}

export interface ResolvedStyleProposalCardOptions {
  changes?: StyleProposalCardChange[];
  appliedIds?: string[];
  note?: string;
}

export function buildStyleProposalCard(
  proposal: StyleProposalRecord,
  changes: StyleProposalCardChange[],
): Record<string, unknown> {
  const formElements: Record<string, unknown>[] = [];

  changes.forEach((c, idx) => {
    formElements.push({
      tag: "checker",
      name: c.id,
      checked: true,
      overall_checkable: true,
      checked_style: {
        show_strikethrough: false,
        opacity: 1,
      },
      text: {
        tag: "lark_md",
        content: formatStyleChangeTitle(c),
      },
      margin: "0px 0px 2px 0px",
    });

    formElements.push({
      tag: "markdown",
      content: formatStyleChangeBody(c),
      text_size: "normal",
      margin: "0px 0px 4px 24px",
    });

    if (idx < changes.length - 1) {
      formElements.push({
        tag: "hr",
        margin: "4px 0px",
      });
    }
  });

  const hasBriefCleanup = changes.some((c) => BRIEF_CLEANUP_TYPES.has(c.type));
  const submitLabel = hasBriefCleanup
    ? "采纳已勾选项（更新 STYLE.md / 项目活文档）"
    : "采纳已勾选项（写入 STYLE.md）";
  const cardTitle = hasBriefCleanup
    ? "个人回复风格与活文档整理提案"
    : "个人回复风格进化提案";

  formElements.push({
    tag: "button",
    name: `style_apply__${proposal.proposalId}`,
    text: { tag: "plain_text", content: submitLabel },
    type: "primary_filled",
    width: "fill",
    form_action_type: "submit",
    margin: "8px 0px 0px 0px",
  });

  const bodyElements: Record<string, unknown>[] = [
    {
      tag: "markdown",
      content: `<font color='grey'>默认已全选；取消不想采纳的勾选后点击下方按钮，即可仅生效勾选项。</font>`,
      text_size: "notation",
      margin: "0px 0px 8px 0px",
    },
    {
      tag: "form",
      name: `style_form_${proposal.proposalId}`,
      direction: "vertical",
      vertical_spacing: "4px",
      margin: "0px 0px 10px 0px",
      elements: formElements,
    },
  ];

  const evidencePanel = buildStyleEvidencePanel(changes);
  if (evidencePanel) {
    bodyElements.push(evidencePanel);
  }

  bodyElements.push({
    tag: "button",
    name: `style_reject__${proposal.proposalId}`,
    text: { tag: "plain_text", content: "全部忽略" },
    type: "danger",
    width: "fill",
    behaviors: [
      {
        type: "callback",
        value: { action: "style:reject", proposal_id: proposal.proposalId },
      },
    ],
    margin: "0px",
  });

  return {
    schema: "2.0",
    config: baseCardConfig(`[风格进化提案] ${proposal.summary}`),
    header: {
      template: "purple",
      title: { tag: "plain_text", content: cardTitle },
      subtitle: { tag: "plain_text", content: proposal.summary },
      text_tag_list: [
        {
          tag: "text_tag",
          text: { tag: "plain_text", content: `待确认 · ${changes.length}项` },
          color: "purple",
        },
      ],
    },
    body: {
      direction: "vertical",
      padding: "12px",
      elements: bodyElements,
    },
  };
}

export function buildResolvedStyleProposalCard(
  proposal: StyleProposalRecord,
  noteOrOpts?: string | ResolvedStyleProposalCardOptions,
): Record<string, unknown> {
  const opts: ResolvedStyleProposalCardOptions =
    typeof noteOrOpts === "string" ? { note: noteOrOpts } : (noteOrOpts ?? {});
  const applied = proposal.status === "applied";
  const changes = opts.changes ?? parseStyleChangesJson(proposal.changesJson);
  const storedAppliedIds = parseAppliedChangeIdsFromStats(proposal.statsJson);

  let appliedSet: Set<string>;
  if (!applied) {
    appliedSet = new Set();
  } else if (opts.appliedIds !== undefined) {
    appliedSet = new Set(opts.appliedIds);
  } else if (storedAppliedIds !== null) {
    appliedSet = new Set(storedAppliedIds);
  } else {
    appliedSet = new Set(changes.map((c) => c.id));
  }

  const totalCount = changes.length;
  const appliedCount = applied ? changes.filter((c) => appliedSet.has(c.id)).length : 0;
  const tagText = applied
    ? totalCount > 0
      ? `已采纳 · ${appliedCount}/${totalCount}项`
      : "已采纳"
    : "已忽略";

  const bodyElements: Record<string, unknown>[] = [];

  if (changes.length > 0) {
    changes.forEach((c, idx) => {
      const isItemApplied = applied && appliedSet.has(c.id);
      if (isItemApplied) {
        bodyElements.push({
          tag: "markdown",
          content: `✅ ${formatStyleChangeTitle(c)}`,
          text_size: "normal",
          margin: "0px 0px 2px 0px",
        });
        bodyElements.push({
          tag: "markdown",
          content: formatStyleChangeBody(c, "已写入", true),
          text_size: "normal",
          margin: "0px 0px 4px 24px",
        });
      } else {
        const suffix = applied ? "（未勾选跳过）" : "（已忽略）";
        bodyElements.push({
          tag: "markdown",
          content: `⏭️ <font color='grey'>${formatStyleChangeTitlePlain(c)}${suffix}</font>`,
          text_size: "normal",
          margin: "0px 0px 2px 0px",
        });
        bodyElements.push({
          tag: "markdown",
          content: `<font color='grey'>${formatStyleChangeBody(c, "原建议", false)}</font>`,
          text_size: "normal",
          margin: "0px 0px 4px 24px",
        });
      }

      if (idx < changes.length - 1) {
        bodyElements.push({
          tag: "hr",
          margin: "4px 0px",
        });
      }
    });
  } else {
    bodyElements.push({
      tag: "markdown",
      content:
        opts.note?.trim() ||
        (applied
          ? "已将建议合并写入你的个人风格配置（`STYLE.md`），后续拟稿立即生效。"
          : "已忽略本次提案，未修改个人风格配置。"),
      text_size: "normal",
      margin: "0px 0px 8px 0px",
    });
  }

  const resolvedTime = formatShortTime(proposal.resolvedAt);
  const timeSuffix = resolvedTime ? ` · ${resolvedTime}` : "";
  const statusBtnText = applied
    ? totalCount > 0
      ? `✓ 已生效 · 采纳 ${appliedCount}/${totalCount} 项（已写入 STYLE.md）`
      : `✓ 已生效（已写入 STYLE.md${timeSuffix}）`
    : "已忽略本次提案（未修改 STYLE.md）";

  bodyElements.push({
    tag: "button",
    text: { tag: "plain_text", content: statusBtnText },
    type: "default",
    width: "fill",
    disabled: true,
    margin: "8px 0px 10px 0px",
  });

  const evidencePanel = buildStyleEvidencePanel(changes);
  if (evidencePanel) {
    bodyElements.push(evidencePanel);
  }

  if (changes.length > 0 && opts.note?.trim()) {
    bodyElements.push({
      tag: "markdown",
      content: `<font color='grey'>${opts.note.trim()}</font>`,
      text_size: "notation",
      margin: "0px 0px 4px 0px",
    });
  }

  const footerParts = [`提案 ${proposal.proposalId}`];
  if (resolvedTime) {
    footerParts.push(`${applied ? "生效于" : "处理于"} ${resolvedTime}`);
  }
  bodyElements.push({
    tag: "markdown",
    content: `<font color='grey'>${footerParts.join(" · ")}</font>`,
    text_size: "notation",
    margin: "0px",
  });

  return {
    schema: "2.0",
    config: baseCardConfig(`[${applied ? "已采纳" : "已忽略"}] ${proposal.summary}`),
    header: {
      template: applied ? "green" : "grey",
      title: { tag: "plain_text", content: "个人回复风格进化提案" },
      subtitle: { tag: "plain_text", content: proposal.summary },
      text_tag_list: [
        {
          tag: "text_tag",
          text: { tag: "plain_text", content: tagText },
          color: applied ? "green" : "neutral",
        },
      ],
    },
    body: {
      direction: "vertical",
      padding: "12px",
      elements: bodyElements,
    },
  };
}
