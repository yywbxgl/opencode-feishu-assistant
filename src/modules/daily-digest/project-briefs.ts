import { z } from "zod";
import { sanitizeProjectFileName } from "../../core/memory-files.js";

export const NamedLinkSchema = z.object({
  title: z.string().min(1),
  url: z.string().default(""),
  note: z.string().default(""),
});

export const RiskSchema = z.object({
  title: z.string().min(1),
  severity: z.string().default("中"),
  owner: z.string().default(""),
  detail: z.string().default(""),
});

export const DecisionSchema = z.object({
  date: z.string().default(""),
  topic: z.string().min(1),
  conclusion: z.string().min(1),
  source: z.string().default(""),
});

export const MilestoneSchema = z.object({
  name: z.string().min(1),
  date: z.string().default(""),
  status: z.string().default(""),
});

export const ContactSchema = z.object({
  name: z.string().min(1),
  role: z.string().default(""),
  note: z.string().default(""),
});

export const TimelineEntrySchema = z.object({
  date: z.string().min(1),
  summary: z.string().min(1),
});

export const MAX_RECENT_UPDATES = 7;

export const ProjectBriefPayloadSchema = z.object({
  summary: z.string().default(""),
  currentBaseline: z.string().default(""),
  openRisksBlockers: z.array(RiskSchema).default([]),
  recentUpdates: z.array(TimelineEntrySchema).default([]),
  decisions: z.array(DecisionSchema).default([]),
  links: z.array(NamedLinkSchema).default([]),
  milestones: z.array(MilestoneSchema).default([]),
  contacts: z.array(ContactSchema).default([]),
});

export type ProjectBriefPayload = z.infer<typeof ProjectBriefPayloadSchema>;

export const ProjectBriefPatchSchema = z.object({
  summary: z.string().optional(),
  currentBaseline: z.string().optional(),
  openRisksBlockers: z.array(RiskSchema).optional(),
  addRecentUpdates: z.array(TimelineEntrySchema).optional(),
  upsertDecisions: z.array(DecisionSchema).optional(),
  upsertLinks: z.array(NamedLinkSchema).optional(),
  upsertMilestones: z.array(MilestoneSchema).optional(),
  upsertContacts: z.array(ContactSchema).optional(),
});

export type ProjectBriefPatch = z.infer<typeof ProjectBriefPatchSchema>;

function upsertByKey<T>(existing: T[], incoming: T[], keyFn: (item: T) => string): T[] {
  const map = new Map<string, T>();
  for (const item of existing) {
    const k = keyFn(item).trim().toLowerCase();
    if (k) map.set(k, item);
  }
  for (const item of incoming) {
    const k = keyFn(item).trim().toLowerCase();
    if (k) map.set(k, item);
  }
  return Array.from(map.values());
}

function mergeRecentUpdatesByDate(
  existing: Array<{ date: string; summary: string }>,
  incoming?: Array<{ date: string; summary: string }>,
): Array<{ date: string; summary: string }> {
  const byDate = new Map<string, string>();

  for (const item of existing) {
    const date = item.date.trim();
    const summary = item.summary.trim();
    if (!date || !summary) continue;
    if (!byDate.has(date)) {
      byDate.set(date, summary);
    }
  }

  if (incoming?.length) {
    const incomingByDate = new Map<string, string>();
    for (const item of incoming) {
      const date = item.date.trim();
      const summary = item.summary.trim();
      if (!date || !summary) continue;
      const prev = incomingByDate.get(date);
      if (!prev) {
        incomingByDate.set(date, summary);
      } else if (!prev.includes(summary)) {
        incomingByDate.set(date, summary.includes(prev) ? summary : `${prev}；${summary}`);
      }
    }
    for (const [date, summary] of incomingByDate.entries()) {
      byDate.set(date, summary);
    }
  }

  return Array.from(byDate.entries())
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, MAX_RECENT_UPDATES)
    .map(([date, summary]) => ({ date, summary }));
}

export function parseProjectBriefPayload(rawJson?: string | null): ProjectBriefPayload {
  if (!rawJson) return ProjectBriefPayloadSchema.parse({});
  try {
    const parsed = ProjectBriefPayloadSchema.parse(JSON.parse(rawJson));
    return {
      ...parsed,
      summary: parsed.summary.trim(),
      currentBaseline: parsed.currentBaseline.trim(),
      recentUpdates: mergeRecentUpdatesByDate(parsed.recentUpdates),
    };
  } catch {
    return ProjectBriefPayloadSchema.parse({});
  }
}

export function mergeProjectBrief(
  current: ProjectBriefPayload,
  patch: ProjectBriefPatch,
): ProjectBriefPayload {
  const recentMerged = mergeRecentUpdatesByDate(current.recentUpdates, patch.addRecentUpdates);

  return ProjectBriefPayloadSchema.parse({
    summary: (patch.summary !== undefined ? patch.summary : current.summary).trim(),
    currentBaseline: (
      patch.currentBaseline !== undefined ? patch.currentBaseline : current.currentBaseline
    ).trim(),
    openRisksBlockers:
      patch.openRisksBlockers !== undefined ? patch.openRisksBlockers : current.openRisksBlockers,
    recentUpdates: recentMerged,
    decisions: patch.upsertDecisions?.length
      ? upsertByKey(current.decisions, patch.upsertDecisions, (x) => x.topic)
      : current.decisions,
    links: patch.upsertLinks?.length
      ? upsertByKey(current.links, patch.upsertLinks, (x) => x.title)
      : current.links,
    milestones: patch.upsertMilestones?.length
      ? upsertByKey(current.milestones, patch.upsertMilestones, (x) => x.name)
      : current.milestones,
    contacts: patch.upsertContacts?.length
      ? upsertByKey(current.contacts, patch.upsertContacts, (x) => x.name)
      : current.contacts,
  });
}

export function renderProjectBriefMarkdown(
  project: string,
  title: string,
  payload: ProjectBriefPayload,
  updatedAt: string,
): string {
  const lines: string[] = [
    `# ${title || project}`,
    "",
    `> 项目代号：\`${project}\` | 最近刷新：${updatedAt}`,
    "> 说明：本文件由每日晚报基于 SQLite 自动渲染生成，手改会在下次更新时覆盖；长期人工背景、口径纠偏或群外事实请直接写在 `KNOWLEDGE.md`（程序只读、永不覆盖），如需修改自动活文档可让助手调用 `feishu.save_project_brief`。",
    "",
    "## 一、项目画像",
    "",
    payload.summary || "（暂无项目简介）",
    "",
    "## 二、当前动态态势",
    "",
  ];

  if (payload.currentBaseline) {
    lines.push(`- **当前基线**：${payload.currentBaseline}`);
  }
  if (payload.openRisksBlockers.length > 0) {
    lines.push("", "**风险与阻塞**", "");
    for (const r of payload.openRisksBlockers) {
      lines.push(
        `- [${r.severity}] **${r.title}**${r.owner ? `（${r.owner}）` : ""}${r.detail ? `：${r.detail}` : ""}`,
      );
    }
  }
  if (payload.recentUpdates.length > 0) {
    lines.push("", "**近期动态速记**", "");
    for (const u of payload.recentUpdates) {
      lines.push(`- \`${u.date}\` ${u.summary}`);
    }
  }

  lines.push("", "## 三、持久知识沉淀", "");
  if (payload.decisions.length > 0) {
    lines.push("**关键技术决策与口径**", "");
    for (const d of payload.decisions) {
      lines.push(
        `- ${d.date ? `[${d.date}] ` : ""}**${d.topic}**：${d.conclusion}${d.source ? `（${d.source}）` : ""}`,
      );
    }
    lines.push("");
  }
  if (payload.milestones.length > 0) {
    lines.push("**关键里程碑**", "");
    for (const m of payload.milestones) {
      lines.push(`- **${m.name}**${m.date ? `（${m.date}）` : ""}${m.status ? `：${m.status}` : ""}`);
    }
    lines.push("");
  }
  if (payload.links.length > 0) {
    lines.push("**核心文档与常用入口**", "");
    for (const l of payload.links) {
      const link = l.url ? `[${l.title}](${l.url})` : l.title;
      lines.push(`- ${link}${l.note ? `：${l.note}` : ""}`);
    }
    lines.push("");
  }
  if (payload.contacts.length > 0) {
    lines.push("**关键接口人**", "");
    for (const c of payload.contacts) {
      lines.push(`- **${c.name}**${c.role ? `（${c.role}）` : ""}${c.note ? `：${c.note}` : ""}`);
    }
    lines.push("");
  }

  return `${lines.join("\n").trim()}\n`;
}

export function renderProjectIndexMarkdown(
  briefs: Array<{
    project: string;
    title: string;
    updatedAt: string;
    baseline: string;
  }>,
): string {
  const lines = [
    "# 项目态势活文档总览",
    "",
    `> 自动生成与刷新时间：${new Date().toISOString()}`,
    "",
    "| 项目 | 本地活文档 | 当前基线 | 最近更新 |",
    "| :--- | :--- | :--- | :--- |",
  ];
  for (const b of briefs) {
    const fileName = `${sanitizeProjectFileName(b.project)}.md`;
    const docLink = `[${b.title}](./${fileName})`;
    lines.push(`| **${b.project}** | ${docLink} | ${b.baseline || "—"} | ${b.updatedAt.slice(0, 10)} |`);
  }
  return `${lines.join("\n")}\n`;
}
