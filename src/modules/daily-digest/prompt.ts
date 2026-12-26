export function buildDailyDigestPrompt(params: {
  dateLabel: string;
  activeProjects: Array<{
    project: string;
    title: string;
    newMessageCount: number;
    sinceTime: string | null;
    newestMessageTime: string;
    wikiUrl: string | null;
  }>;
  personalTrack: {
    enabled: boolean;
    hasEvidence: boolean;
    sentMessageCount: number;
    meetingCount: number;
    archiveDocUrl: string;
    pushMarkdownMessage: boolean;
  };
  projectPushCard: boolean;
  syncWarning?: string | null;
}): string {
  const lines: string[] = [
    `【每日双轨晚报自动生成 · ${params.dateLabel}】`,
    "你正在后台独立完成今日「项目进展晚报」与「个人工作回顾」两条独立轨道的整理与推送（晚报分 2 张独立发送，不合并、不向用户提问）：",
  ];

  if (params.syncWarning) {
    lines.push(`⚠️ 同步前提示（不影响已有归档蒸馏）：${params.syncWarning}`);
  }

  if (params.activeProjects.length > 0) {
    lines.push(
      "",
      "### 轨道一：项目态势活文档 + 项目晚报卡片（第 1 张）",
      "1. 为避免上下文膨胀，请【逐个项目】调用 `feishu_get_project_digest_bundle`（传 `projects: [\"<PROJECT>\"]`, `include_messages: true`）拉取当前活文档与增量消息。",
      "2. 严格遵守【三段式结构 + 增量沉淀不丢旧结论】，对每个项目调用 `feishu_save_project_brief` 更新（传 `last_digest_message_time`；最后一个项目传 `update_index_page: true`）。",
      params.projectPushCard
        ? `3. 若今日确实存在实质项目进展或重点风险，调用一次 \`feishu_push_project_evening_brief\`（传 \`date_label: "${params.dateLabel}"\`）推送【第 1 张：项目进展晚报 Card 2.0】（严禁写 todo / 待办催办）。`
        : "3. 当前已关闭项目晚报卡片推送，仅更新活文档即可。",
      "",
      "本次有新增消息的项目清单：",
      JSON.stringify(params.activeProjects, null, 2),
    );
  }

  if (params.personalTrack.enabled && params.personalTrack.hasEvidence) {
    lines.push(
      "",
      "### 轨道二：个人每日工作回顾 Card 2.0（第 2 张）+ 个人日报文档增量归档",
      `今日采集到本人有效发出消息 ${params.personalTrack.sentMessageCount} 条、参会记录 ${params.personalTrack.meetingCount} 场。`,
      `1. 调用 \`feishu_collect_personal_recap\`（传 \`date_label: "${params.dateLabel}"\`）拉取今日个人发出消息、**每个活跃会话的当天完整上下文段（\`conversationContexts\`）**以及**会议实际参会时段（\`actualParticipationRange\`）与智能纪要正文（\`detailSnippet\`）**。`,
      "2. 务必结合 `conversationContexts` 还原每条短回复背后的完整工作背景（如具体人名、PR/Gerrit/Jira 等单号、模块名、测试/排查结论与会议对齐节点），按工作事项归类提炼为简短务实的中文条目（绝不猜测或编造未核实结论）：",
      "   - `work_items`（今天做了什么）：每条用 1-2 句平实中文写清具体完成/排查/审查/推进的事项，保留真实单号、人名与关键技术结论；",
      "   - `communication_items`（沟通）：仅记录有实质信息的沟通或会议（带本人实际参会时段，若有纪要写核心结论，无纪要仅记参会事实；不重复 `work_items` 已涵盖事项）；",
      "   - 【绝对红线】严禁出现“接下来要跟”、待办清单、提醒或下一步计划。",
      params.personalTrack.pushMarkdownMessage
        ? `3. 调用 \`feishu_push_personal_recap\`（传 \`date_label: "${params.dateLabel}"\`、\`work_items\`、\`communication_items\`、\`archive_to_doc: true\`）：自动推送【第 2 张：个人工作回顾 Card 2.0】并同步按日期倒序增量归档至个人日报文档${params.personalTrack.archiveDocUrl ? `（\`${params.personalTrack.archiveDocUrl}\`）` : ""}（内置 XML 块级更新与回读校验，永不整篇覆盖）。`
        : "3. 当前已关闭个人回顾卡片推送。",
    );
  }

  lines.push(
    "",
    "严禁向任何外部群或他人私聊发消息；完成后输出简短执行摘要（包含已更新项目与推送消息 ID）即可。",
  );

  return lines.join("\n");
}
