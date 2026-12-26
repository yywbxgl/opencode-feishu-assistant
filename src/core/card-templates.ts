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

export function buildPendingApprovalCard(draft: DraftRecord): Record<string, unknown> {
  const label = chatLabel(draft);
  const origExcerpt = truncate(cleanFeishuHtml(draft.originalContent), 280);
  const title =
    draft.chatType === "p2p" ? `${draft.senderName} 发来私聊` : `${draft.senderName} @了你`;
  const subtitle =
    draft.chatType === "p2p" ? "单聊消息" : `群聊 · ${draft.chatName || draft.chatId}`;

  const taskLines =
    draft.suggestedTasks.length > 0
      ? `\n\n**识别事项**\n${draft.suggestedTasks.map((t) => `- ${t}`).join("\n")}`
      : "";

  const elements: Record<string, unknown>[] = [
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
              content: `**任务分析**\n${draft.analysis.trim()}${taskLines}`,
              text_size: "normal",
              margin: "0px",
            },
          ],
        },
      ],
    },
  ];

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

  const footerParts = [`草稿 ${draft.draftId}`];
  if (draft.analysisSessionId) {
    footerParts.push(`Session: ${draft.analysisSessionId}`);
  }
  elements.push({
    tag: "markdown",
    content: `<font color='grey'>${footerParts.join(" · ")}</font>`,
    text_size: "notation",
    margin: "0px",
  });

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
  const tagText = isSent ? "已发送" : "已丢弃";
  const template = isSent ? "green" : "grey";
  const label = chatLabel(draft);

  const bodyLines = [
    `**会话**：${label}`,
    isSent ? `**已发送回复**\n${draft.replyText}` : "**状态**：草稿已丢弃，未对外发送。",
  ];
  if (resultNote) {
    bodyLines.push(`\n<font color='grey'>${resultNote}</font>`);
  }

  return {
    schema: "2.0",
    config: baseCardConfig(`[${tagText}] ${label}`),
    header: {
      template,
      title: { tag: "plain_text", content: `${tagText} · ${draft.senderName}` },
      subtitle: { tag: "plain_text", content: label },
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
      elements: [
        {
          tag: "markdown",
          content: bodyLines.join("\n\n"),
          text_size: "normal",
          margin: "0px",
        },
      ],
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

export function buildProjectEveningBriefCard(params: {
  dateLabel: string;
  projectUpdates: Array<{ project: string; summary: string; wikiUrl?: string }>;
  highlights?: string[];
  wikiIndexUrl?: string;
  emptyNote?: string;
}): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [];

  if (params.projectUpdates.length > 0) {
    const lines = params.projectUpdates.map((item) => {
      const link = item.wikiUrl ? ` [查看活文档](${item.wikiUrl})` : "";
      return `- **${item.project}**：${item.summary}${link}`;
    });
    elements.push({
      tag: "markdown",
      content: `**项目最新进展**\n${lines.join("\n")}`,
      text_size: "normal",
      margin: "0px 0px 10px 0px",
    });
  } else if (!params.highlights || params.highlights.length === 0) {
    elements.push({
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

  if (params.highlights && params.highlights.length > 0) {
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      background_style: "orange-50",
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
              content: `**今日重点关注**\n${params.highlights.map((h) => `- ${h}`).join("\n")}`,
              text_size: "normal",
              margin: "0px",
            },
          ],
        },
      ],
    });
  }

  if (params.wikiIndexUrl) {
    elements.push({
      tag: "button",
      text: { tag: "plain_text", content: "打开项目活文档总览" },
      type: "default",
      width: "fill",
      behaviors: [{ type: "open_url", default_url: params.wikiIndexUrl }],
      margin: "0px",
    });
  }

  return {
    schema: "2.0",
    config: baseCardConfig(`[项目晚报] ${params.dateLabel}`),
    header: {
      template: "indigo",
      title: { tag: "plain_text", content: `项目进展晚报 · ${params.dateLabel}` },
      subtitle: { tag: "plain_text", content: "基于今日高信噪比项目群讨论自动蒸馏" },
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
  workItems: string[];
  communicationItems: string[];
  archiveDocUrl?: string;
  emptyNote?: string;
}): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [];

  if (params.workItems.length === 0 && params.communicationItems.length === 0) {
    elements.push({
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

  if (params.workItems.length > 0) {
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      background_style: "blue-50",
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
              content: `**今天做了什么**\n${params.workItems.map((item) => `- ${item}`).join("\n")}`,
              text_size: "normal",
              margin: "0px",
            },
          ],
        },
      ],
    });
  }

  if (params.communicationItems.length > 0) {
    elements.push({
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
              content: `**沟通**\n${params.communicationItems.map((item) => `- ${item}`).join("\n")}`,
              text_size: "normal",
              margin: "0px",
            },
          ],
        },
      ],
    });
  }

  if (params.archiveDocUrl) {
    elements.push({
      tag: "button",
      text: { tag: "plain_text", content: "打开个人工作日报文档" },
      type: "default",
      width: "fill",
      behaviors: [{ type: "open_url", default_url: params.archiveDocUrl }],
      margin: "0px",
    });
  }

  return {
    schema: "2.0",
    config: baseCardConfig(`[个人晚报] ${params.dateLabel}`),
    header: {
      template: "turquoise",
      title: { tag: "plain_text", content: `个人工作回顾 · ${params.dateLabel}` },
      subtitle: { tag: "plain_text", content: "基于今日已核实的飞书工作消息与参会记录整理" },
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
  l0_ignore_rule_add: "L0忽略规则",
  tone_update: "整体语气",
  max_reply_sentences_update: "最大句数",
};

function formatStyleChangeTitle(c: StyleProposalCardChange): string {
  const typeLabel = STYLE_TYPE_LABELS[c.type] ?? c.type;
  if (c.key) {
    return `**[${typeLabel}] ${c.key}**`;
  }
  return `**[${typeLabel}] ${truncate(c.description, 42)}**`;
}

function formatStyleChangeBody(c: StyleProposalCardChange): string {
  if (c.value !== undefined && String(c.value).trim() !== "") {
    const valStr = String(c.value).trim();
    if (c.key) {
      return `拟写入：\`${c.key}\` → ${valStr}`;
    }
    return `拟写入：${valStr}`;
  }
  return c.description;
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

  formElements.push({
    tag: "button",
    name: `style_apply__${proposal.proposalId}`,
    text: { tag: "plain_text", content: "采纳已勾选项（写入 styleProfile）" },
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

  const evidenced = changes.filter((c) => c.evidence && c.evidence.trim().length > 0);
  if (evidenced.length > 0) {
    const evidenceMd = evidenced
      .map((c) => {
        const label = STYLE_TYPE_LABELS[c.type] ?? c.type;
        const head = c.key ? `[${label}] ${c.key}` : `[${label}] ${c.id}`;
        return `**${head}**\n${c.evidence!.trim()}`;
      })
      .join("\n\n");

    bodyElements.push({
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
    });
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
      title: { tag: "plain_text", content: "个人回复风格进化提案" },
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
  note?: string,
): Record<string, unknown> {
  const applied = proposal.status === "applied";
  const tag = applied ? "已采纳" : "已忽略";
  return {
    schema: "2.0",
    config: baseCardConfig(`[${tag}] 风格进化提案`),
    header: {
      template: applied ? "green" : "grey",
      title: { tag: "plain_text", content: `风格进化提案 · ${tag}` },
      subtitle: { tag: "plain_text", content: proposal.summary },
      text_tag_list: [
        {
          tag: "text_tag",
          text: { tag: "plain_text", content: tag },
          color: applied ? "green" : "neutral",
        },
      ],
    },
    body: {
      direction: "vertical",
      padding: "12px",
      elements: [
        {
          tag: "markdown",
          content:
            note ||
            (applied
              ? "已将建议合并写入你的个人风格配置（`styleProfile`），后续拟稿立即生效。"
              : "已忽略本次提案，未修改个人风格配置。"),
          text_size: "normal",
          margin: "0px",
        },
      ],
    },
  };
}
