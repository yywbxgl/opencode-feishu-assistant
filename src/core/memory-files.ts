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

  lines.push("", "## 专业术语与缩写表 (Glossary)");
  const glossaryEntries = Object.entries(normalized.glossary).sort(([a], [b]) => a.localeCompare(b));
  if (glossaryEntries.length === 0) {
    lines.push("- （暂无术语条目）");
  } else {
    lines.push("| 术语 / 缩写 | 含义 / 规范用法 |", "| :--- | :--- |");
    for (const [k, v] of glossaryEntries) {
      lines.push(`| ${escapePipe(k)} | ${escapePipe(v)} |`);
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
      if (!key || /^:?-+:?$/.test(key) || key === "术语 / 缩写" || key === "联系人 / 群") {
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

  const glossaryLines = findSection(["术语", "glossary"]);
  const glossary = glossaryLines ? parseBulletOrTableMap(glossaryLines) : base.glossary;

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
    glossary,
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
