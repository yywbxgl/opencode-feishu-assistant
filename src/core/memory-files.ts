import fs from "node:fs";
import path from "node:path";
import { StyleProfileSchema, type StyleProfile } from "../config/schema.js";
import type { AssistantPaths } from "../config/store.js";

function atomicWriteUtf8(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function sanitizeProjectFileName(project: string): string {
  const cleaned = project
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "project";
}

function escapePipe(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function unescapePipe(value: string): string {
  return value.replace(/\\\|/g, "|").trim();
}

/**
 * Render `StyleProfile` into a clean, human-editable Markdown file (`STYLE.md`).
 * Both humans and LLMs can read/edit this file directly; changes round-trip cleanly.
 */
export function renderStyleMarkdown(profile: StyleProfile): string {
  const normalized = StyleProfileSchema.parse(profile);
  const lines: string[] = [
    "# 个人飞书回复风格配置 (STYLE.md)",
    "",
    "> 本文件可直接手动编辑，也会在你点击飞书「风格自进化提案卡」采纳按钮后自动同步更新。",
    "",
    "## 基本设置",
    `- **ownerName**: ${normalized.ownerName}`,
    `- **language**: ${normalized.language}`,
    `- **maxReplySentences**: ${normalized.maxReplySentences}`,
    `- **signOff**: ${normalized.signOff}`,
    "",
    "## 沟通基调 (Tone)",
    normalized.tone,
    "",
    "## 回复与过滤规则 (Reply Rules)",
  ];

  if (normalized.replyRules.length === 0) {
    lines.push("- （暂无自定义规则）");
  } else {
    for (const rule of normalized.replyRules) {
      lines.push(`- ${rule.replace(/\r?\n/g, " ").trim()}`);
    }
  }

  lines.push("", "## 联系人与群沟通偏好 (Contact Preferences)");
  const contactEntries = Object.entries(normalized.contactPreferences).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (contactEntries.length === 0) {
    lines.push("- （暂无联系人偏好）");
  } else {
    lines.push("| 联系人 / 群 | 偏好说明 |", "| :--- | :--- |");
    for (const [k, v] of contactEntries) {
      lines.push(`| ${escapePipe(k)} | ${escapePipe(v)} |`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function parseBulletOrTableMap(sectionLines: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of sectionLines) {
    const line = rawLine.trim();
    if (
      !line ||
      line.startsWith("<!--") ||
      /^[-*]\s*（暂无[^）]*）$/.test(line)
    ) {
      continue;
    }
    if (line.startsWith("|")) {
      // Markdown table row
      const cells = line
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split(/(?<!\\)\|/)
        .map((c) => unescapePipe(c));
      if (cells.length < 2) continue;
      const [key, val] = cells;
      if (!key || /^:?-+:?$/.test(key) || key === "联系人 / 群") {
        continue;
      }
      if (val !== undefined) {
        result[key] = val;
      }
      continue;
    }
    const bulletMatch = line.match(/^[-*]\s+(?:\*\*)?([^:*]+?)(?:\*\*)?\s*[:：]\s*(.+)$/);
    if (bulletMatch) {
      const key = bulletMatch[1]!.trim();
      const val = bulletMatch[2]!.trim();
      if (key && val) result[key] = val;
    }
  }
  return result;
}

/**
 * Parse a human-edited `STYLE.md` back into a validated `StyleProfile`.
 * Missing fields fall back to schema defaults.
 */
export function parseStyleMarkdown(markdown: string): StyleProfile {
  const base = StyleProfileSchema.parse({});
  const sections = new Map<string, string[]>();
  let currentHeading = "";

  for (const line of markdown.split(/\r?\n/)) {
    const h2 = line.match(/^##\s+(.+?)\s*$/);
    if (h2) {
      currentHeading = h2[1]!.trim().toLowerCase();
      if (!sections.has(currentHeading)) sections.set(currentHeading, []);
      continue;
    }
    if (currentHeading) {
      sections.get(currentHeading)!.push(line);
    }
  }

  const findSection = (keywords: string[]): string[] | undefined => {
    for (const [heading, lines] of sections.entries()) {
      if (keywords.some((kw) => heading.includes(kw))) return lines;
    }
    return undefined;
  };

  let ownerName = base.ownerName;
  let language = base.language;
  let maxReplySentences = base.maxReplySentences;
  let signOff = base.signOff;

  const basicLines = findSection(["基本设置", "basic", "meta"]);
  if (basicLines) {
    for (const rawLine of basicLines) {
      const m = rawLine.trim().match(/^[-*]\s+(?:\*\*)?([a-zA-Z0-9_]+)(?:\*\*)?\s*[:：]\s*(.*)$/);
      if (!m) continue;
      const key = m[1]!.trim();
      const val = m[2]!.trim();
      if (key === "ownerName") ownerName = val;
      else if (key === "language" && val) language = val;
      else if (key === "signOff") signOff = val;
      else if (key === "maxReplySentences") {
        const parsed = Number.parseInt(val, 10);
        if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 20) {
          maxReplySentences = parsed;
        }
      }
    }
  }

  let tone = base.tone;
  const toneLines = findSection(["沟通基调", "tone"]);
  if (toneLines) {
    const joined = toneLines
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith(">"))
      .join(" ")
      .trim();
    if (joined) tone = joined;
  }

  let replyRules = base.replyRules;
  const rulesLines = findSection(["回复与过滤规则", "reply rules", "rules"]);
  if (rulesLines) {
    const parsedRules: string[] = [];
    for (const rawLine of rulesLines) {
      const line = rawLine.trim();
      const m = line.match(/^[-*]\s+(.+)$/);
      if (!m) continue;
      const text = m[1]!.trim();
      if (!text || text.includes("暂无自定义规则")) continue;
      parsedRules.push(text);
    }
    replyRules = parsedRules;
  }

  const contactLines = findSection(["联系人", "contact"]);
  const contactPreferences = contactLines
    ? parseBulletOrTableMap(contactLines)
    : base.contactPreferences;

  return StyleProfileSchema.parse({
    ownerName,
    language,
    tone,
    maxReplySentences,
    replyRules,
    contactPreferences,
    signOff,
  });
}

export interface DailyRecapSection {
  date: string;
  body: string;
}

export interface DailyRecapQueryOptions {
  /** Filter by specific YYYY-MM month; when omitted, scans monthly files newest-first */
  month?: string;
  /** Inclusive start date YYYY-MM-DD */
  sinceDate?: string;
  /** Inclusive end date YYYY-MM-DD */
  untilDate?: string;
  /** Look back N calendar days ending at `now` in `timezone` (ignored if `month` or `sinceDate` is set) */
  days?: number;
  /** Case-insensitive whitespace-separated keyword filter */
  query?: string;
  /** Max date sections to return (default 14, max 60) */
  limit?: number;
  /** Timezone used to resolve `days` cutoff (default "Asia/Shanghai") */
  timezone?: string;
  /** Optional clock override for deterministic tests */
  now?: Date;
}

export interface DailyRecapQueryResult {
  sections: DailyRecapSection[];
  totalMatched: number;
  scannedMonths: string[];
  markdown: string;
}

function formatDateInTimeZone(date: Date, timeZone = "Asia/Shanghai"): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback to UTC when timezone is invalid
  }
  return date.toISOString().slice(0, 10);
}

function subtractCalendarDays(dateLabel: string, deltaDays: number): string {
  const m = dateLabel.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateLabel;
  const utcMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) - deltaDays);
  return new Date(utcMs).toISOString().slice(0, 10);
}

export interface PersonalRecapItem {
  topic: string;
  detail: string;
}

export function formatPersonalRecapItem(item: PersonalRecapItem): string {
  const topic = item.topic.replace(/\r?\n+/g, " ").trim();
  const detail = item.detail.replace(/\r?\n+/g, " ").trim();
  if (topic && detail) return `**${topic}**：${detail}`;
  return topic ? `**${topic}**` : detail;
}

function resolveDailyMonthKey(dateOrMonth: string): string {
  const m = dateOrMonth.trim().match(/^(\d{4}-\d{2})/);
  if (m) return m[1]!;
  return sanitizeProjectFileName(dateOrMonth);
}

function buildDefaultDailyHeader(monthKey: string): string {
  return [
    `# 个人每日工作回顾 (${monthKey})`,
    "",
    `> 本文件按日期倒序自动归档 ${monthKey} 的每日工作与沟通记录，同一天重跑会自动刷新当天章节；你也可以直接编辑或让助手按需修改。`,
  ].join("\n");
}

export function renderDailyRecapBody(params: { items: PersonalRecapItem[] }): string {
  const lines = params.items.map(formatPersonalRecapItem).filter(Boolean);
  return lines.map((line) => `- ${line}`).join("\n");
}

export function parseDailyRecapMarkdown(markdown: string): {
  header: string;
  sections: DailyRecapSection[];
} {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const headerLines: string[] = [];
  const sections: DailyRecapSection[] = [];
  let currentDate: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (!currentDate) return;
    sections.push({
      date: currentDate,
      body: currentLines.join("\n").trim(),
    });
    currentDate = null;
    currentLines = [];
  };

  for (const line of lines) {
    const m = line.match(/^##\s+(\d{4}-\d{2}-\d{2})\s*$/);
    if (m) {
      flush();
      currentDate = m[1]!;
      continue;
    }
    if (currentDate) {
      currentLines.push(line);
    } else {
      headerLines.push(line);
    }
  }
  flush();

  return {
    header: headerLines.join("\n").trim(),
    sections,
  };
}

/**
 * Deterministically upsert a single day's personal work recap into a monthly file (`daily/YYYY-MM.md`):
 * - Keeps `## YYYY-MM-DD` sections strictly newest-first (descending).
 * - Refreshes the target date in place without duplicating it.
 * - Preserves all other dates verbatim (including manual edits).
 */
export function upsertDailyRecapMarkdown(
  existingMarkdown: string,
  params: {
    dateLabel: string;
    items: PersonalRecapItem[];
  },
): {
  markdown: string;
  action: "inserted" | "updated" | "skipped_empty";
} {
  const body = renderDailyRecapBody(params);
  if (!body) {
    return { markdown: existingMarkdown, action: "skipped_empty" };
  }

  const parsed = parseDailyRecapMarkdown(existingMarkdown);
  const header = parsed.header || buildDefaultDailyHeader(resolveDailyMonthKey(params.dateLabel));
  const byDate = new Map<string, string>();
  for (const sec of parsed.sections) {
    if (!byDate.has(sec.date)) {
      byDate.set(sec.date, sec.body);
    }
  }

  const existed = byDate.has(params.dateLabel);
  byDate.set(params.dateLabel, body);

  const orderedDates = Array.from(byDate.keys()).sort((a, b) => b.localeCompare(a));
  const parts: string[] = [header];
  for (const date of orderedDates) {
    const secBody = byDate.get(date) ?? "";
    parts.push(secBody ? `## ${date}\n\n${secBody}` : `## ${date}`);
  }

  return {
    markdown: `${parts.join("\n\n")}\n`,
    action: existed ? "updated" : "inserted",
  };
}

export interface ManualKnowledgeDocument {
  path: string;
  exists: boolean;
  updatedAt: string | null;
  /** Effective user-authored Markdown (empty string when file is missing or only contains default boilerplate/comments). */
  content: string;
}

const DEFAULT_KNOWLEDGE_HEADER_LINES = [
  "# 人工项目知识库 (KNOWLEDGE.md)",
  "",
  "> 本文件由你本人手动维护，程序仅只读引用、绝不自动改写或覆盖。",
  "> 建议按 `## <项目名>` 分节记录关键背景、核心文档入口、固定口径或极少数内部黑话（也可自由书写）；与自动活文档存在差异时，系统会结合文件修改时间与近期群聊证据综合裁决。",
];

const DEFAULT_KNOWLEDGE_BOILERPLATE_SET = new Set(
  DEFAULT_KNOWLEDGE_HEADER_LINES.map((l) => l.trim()).filter(Boolean),
);

export function renderDefaultKnowledgeMarkdown(): string {
  return [
    ...DEFAULT_KNOWLEDGE_HEADER_LINES,
    "",
    "<!--",
    "示例（取消注释后按需修改）：",
    "## 全局背景",
    "- 跨项目通用的角色分工、环境约定或对外口径",
    "",
    "## ALPHA",
    "- 定位与别名：核心诊断平台（内部别称 XX）",
    "- 固定口径：对外统一按 v2.0 协议对接",
    "- 核心入口：https://example.invalid/alpha",
    "-->",
    "",
  ].join("\n");
}

function stripHtmlComments(markdown: string): string {
  return markdown.replace(/<!--[\s\S]*?-->/g, "");
}

function isBoilerplateOnly(strippedMarkdown: string): boolean {
  const nonEmptyLines = strippedMarkdown
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (nonEmptyLines.length === 0) return true;
  return nonEmptyLines.every((line) => DEFAULT_KNOWLEDGE_BOILERPLATE_SET.has(line));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesProjectToken(haystackLower: string, tokenLower: string): boolean {
  if (!tokenLower) return false;
  if (/^[a-z0-9_-]+$/.test(tokenLower)) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(tokenLower)}(?![a-z0-9])`);
    return re.test(haystackLower);
  }
  return haystackLower.includes(tokenLower);
}

function isGlobalKnowledgeHeading(heading: string): boolean {
  const lower = heading.trim().toLowerCase();
  return ["全局", "通用", "公共", "global", "general", "common"].some((kw) => lower.includes(kw));
}

function matchesProjectHeading(heading: string, project: string): boolean {
  const h = heading.trim().toLowerCase();
  const p = project.trim().toLowerCase();
  if (!h || !p) return false;
  if (h === p) return true;
  if (matchesProjectToken(h, p)) return true;
  const headingPrimary = h.split(/[\s（(—\-:：/]+/).find(Boolean) ?? "";
  if (headingPrimary.length >= 2 && matchesProjectToken(p, headingPrimary)) {
    return true;
  }
  return false;
}

/**
 * Extract the relevant portion of `KNOWLEDGE.md` for a single project (for daily digest distillation):
 * - If the file has no `##` sections (free-form notes), returns the full effective content.
 * - If the file uses `##` sections, returns any non-boilerplate preamble, global sections, and
 *   sections whose heading matches `project`. Returns `""` if no section applies.
 */
export function extractKnowledgeForProject(markdown: string, project: string): string {
  const stripped = stripHtmlComments(markdown).replace(/\r\n/g, "\n").trim();
  if (!stripped || isBoilerplateOnly(stripped)) return "";

  const lines = stripped.split("\n");
  const preambleLines: string[] = [];
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let current: { heading: string; lines: string[] } | null = null;

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+?)\s*$/);
    if (h2) {
      current = { heading: h2[1]!.trim(), lines: [line] };
      sections.push(current);
      continue;
    }
    if (current) {
      current.lines.push(line);
    } else {
      preambleLines.push(line);
    }
  }

  if (sections.length === 0) {
    return stripped;
  }

  const preambleCustom = preambleLines
    .filter((line) => {
      const t = line.trim();
      return t.length > 0 && !DEFAULT_KNOWLEDGE_BOILERPLATE_SET.has(t);
    })
    .join("\n")
    .trim();

  const matchedBlocks: string[] = [];
  if (preambleCustom) {
    matchedBlocks.push(preambleCustom);
  }
  for (const sec of sections) {
    if (isGlobalKnowledgeHeading(sec.heading) || matchesProjectHeading(sec.heading, project)) {
      const body = sec.lines.join("\n").trim();
      if (body) matchedBlocks.push(body);
    }
  }

  return matchedBlocks.join("\n\n").trim();
}

export class MemoryFiles {
  readonly paths: AssistantPaths;

  constructor(paths: AssistantPaths) {
    this.paths = paths;
  }

  /**
   * Load `StyleProfile` directly from `STYLE.md` (single source of truth).
   * If `STYLE.md` does not exist yet, auto-bootstraps it with schema defaults.
   */
  loadStyleProfile(opts?: { bootstrapIfMissing?: boolean }): StyleProfile {
    if (fs.existsSync(this.paths.stylePath)) {
      try {
        const md = fs.readFileSync(this.paths.stylePath, "utf8");
        return parseStyleMarkdown(md);
      } catch {
        return StyleProfileSchema.parse({});
      }
    }
    const defaults = StyleProfileSchema.parse({});
    if (opts?.bootstrapIfMissing !== false) {
      try {
        this.saveStyleProfile(defaults);
      } catch {
        // Non-fatal if directory is read-only
      }
    }
    return defaults;
  }

  saveStyleProfile(profile: StyleProfile): string {
    const md = renderStyleMarkdown(profile);
    atomicWriteUtf8(this.paths.stylePath, md);
    return this.paths.stylePath;
  }

  /**
   * Create an initial `STYLE.md` if it does not exist yet, optionally prefilling `ownerName`.
   * Never overwrites an existing `STYLE.md`.
   */
  bootstrapStyleIfMissing(ownerName?: string): boolean {
    if (fs.existsSync(this.paths.stylePath)) return false;
    const defaults = StyleProfileSchema.parse(ownerName?.trim() ? { ownerName: ownerName.trim() } : {});
    this.saveStyleProfile(defaults);
    return true;
  }

  readStyleMarkdown(): string {
    if (!fs.existsSync(this.paths.stylePath)) {
      const defaults = StyleProfileSchema.parse({});
      try {
        this.saveStyleProfile(defaults);
      } catch {
        return renderStyleMarkdown(defaults);
      }
    }
    return fs.readFileSync(this.paths.stylePath, "utf8");
  }

  /**
   * Read the human-maintained `KNOWLEDGE.md` in strict read-only mode.
   * Never creates or overwrites the file; returns empty `content` when missing
   * or when the file still contains only the default template/comments.
   */
  loadManualKnowledge(): ManualKnowledgeDocument {
    const filePath = this.paths.knowledgePath;
    if (!fs.existsSync(filePath)) {
      return { path: filePath, exists: false, updatedAt: null, content: "" };
    }
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const stat = fs.statSync(filePath);
      const updatedAt = stat.mtime.toISOString();
      const stripped = stripHtmlComments(raw).replace(/\r\n/g, "\n").trim();
      const content = !stripped || isBoilerplateOnly(stripped) ? "" : stripped;
      return { path: filePath, exists: true, updatedAt, content };
    } catch {
      return { path: filePath, exists: false, updatedAt: null, content: "" };
    }
  }

  /**
   * Create an initial `KNOWLEDGE.md` template if it does not exist yet.
   * Never overwrites an existing `KNOWLEDGE.md`.
   */
  bootstrapKnowledgeIfMissing(): boolean {
    if (fs.existsSync(this.paths.knowledgePath)) return false;
    atomicWriteUtf8(this.paths.knowledgePath, renderDefaultKnowledgeMarkdown());
    return true;
  }

  writeProjectBriefMarkdown(project: string, markdown: string): string {
    const filePath = path.join(this.paths.projectsDir, `${sanitizeProjectFileName(project)}.md`);
    atomicWriteUtf8(filePath, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
    return filePath;
  }

  writeProjectIndexMarkdown(markdown: string): string {
    const filePath = path.join(this.paths.projectsDir, "INDEX.md");
    atomicWriteUtf8(filePath, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
    return filePath;
  }

  listProjectMarkdownFiles(): string[] {
    if (!fs.existsSync(this.paths.projectsDir)) return [];
    return fs
      .readdirSync(this.paths.projectsDir)
      .filter((name) => name.endsWith(".md") && name !== "INDEX.md")
      .sort()
      .map((name) => path.join(this.paths.projectsDir, name));
  }

  resolveDailyMonthPath(dateOrMonth: string): string {
    return path.join(this.paths.dailyDir, `${resolveDailyMonthKey(dateOrMonth)}.md`);
  }

  listDailyMarkdownFiles(): string[] {
    if (!fs.existsSync(this.paths.dailyDir)) return [];
    return fs
      .readdirSync(this.paths.dailyDir)
      .filter((name) => name.endsWith(".md"))
      .sort((a, b) => b.localeCompare(a))
      .map((name) => path.join(this.paths.dailyDir, name));
  }

  readDailyMarkdown(dateOrMonth: string): string {
    const filePath = this.resolveDailyMonthPath(dateOrMonth);
    if (!fs.existsSync(filePath)) return "";
    return fs.readFileSync(filePath, "utf8");
  }

  queryDailyRecap(opts?: DailyRecapQueryOptions): DailyRecapQueryResult {
    const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 14), 1), 60);
    const monthFilter = opts?.month?.trim() ? resolveDailyMonthKey(opts.month.trim()) : undefined;
    const untilDate = opts?.untilDate?.trim() || undefined;
    let sinceDate = opts?.sinceDate?.trim() || undefined;

    if (!sinceDate && !monthFilter && opts?.days && opts.days > 0) {
      const todayLabel = formatDateInTimeZone(opts.now ?? new Date(), opts.timezone ?? "Asia/Shanghai");
      sinceDate = subtractCalendarDays(todayLabel, Math.max(0, Math.trunc(opts.days) - 1));
    }

    const sinceMonth = sinceDate && /^\d{4}-\d{2}/.test(sinceDate) ? sinceDate.slice(0, 7) : undefined;
    const untilMonth = untilDate && /^\d{4}-\d{2}/.test(untilDate) ? untilDate.slice(0, 7) : undefined;

    const candidateFiles = monthFilter
      ? (() => {
          const p = this.resolveDailyMonthPath(monthFilter);
          return fs.existsSync(p) ? [p] : [];
        })()
      : this.listDailyMarkdownFiles();

    const queryTokens = (opts?.query ?? "")
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const scannedMonths: string[] = [];
    const byDate = new Map<string, DailyRecapSection>();

    for (const filePath of candidateFiles) {
      const baseMonth = path.basename(filePath, ".md");
      if (/^\d{4}-\d{2}$/.test(baseMonth)) {
        if (sinceMonth && baseMonth < sinceMonth) continue;
        if (untilMonth && baseMonth > untilMonth) continue;
      }
      scannedMonths.push(baseMonth);
      let raw: string;
      try {
        raw = fs.readFileSync(filePath, "utf8");
      } catch {
        continue;
      }
      const parsed = parseDailyRecapMarkdown(raw);
      for (const sec of parsed.sections) {
        if (sinceDate && sec.date < sinceDate) continue;
        if (untilDate && sec.date > untilDate) continue;
        if (queryTokens.length > 0) {
          const haystack = `${sec.date}\n${sec.body}`.toLowerCase();
          if (!queryTokens.every((tok) => haystack.includes(tok))) continue;
        }
        if (!byDate.has(sec.date)) {
          byDate.set(sec.date, sec);
        }
      }
    }

    const allMatched = Array.from(byDate.values()).sort((a, b) => b.date.localeCompare(a.date));
    const sections = allMatched.slice(0, limit);
    const markdown = sections
      .map((s) => (s.body ? `## ${s.date}\n\n${s.body}` : `## ${s.date}`))
      .join("\n\n");

    return {
      sections,
      totalMatched: allMatched.length,
      scannedMonths,
      markdown,
    };
  }

  upsertDailyRecap(params: {
    dateLabel: string;
    items: PersonalRecapItem[];
  }): {
    filePath: string;
    action: "inserted" | "updated" | "skipped_empty";
  } {
    const filePath = this.resolveDailyMonthPath(params.dateLabel);
    const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
    const { markdown, action } = upsertDailyRecapMarkdown(existing, params);
    if (action !== "skipped_empty") {
      atomicWriteUtf8(filePath, markdown);
    }
    return { filePath, action };
  }
}
