import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StyleProfileSchema } from "../src/config/schema.js";
import { resolveAssistantPaths } from "../src/config/store.js";
import {
  MemoryFiles,
  parseDailyRecapMarkdown,
  parseStyleMarkdown,
  renderStyleMarkdown,
  sanitizeProjectFileName,
  upsertDailyRecapMarkdown,
} from "../src/core/memory-files.js";

const tmpDirs: string[] = [];
function makeTmpHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-memfiles-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Markdown-first MemoryFiles (STYLE.md + projects/*.md)", () => {
  it("round-trips StyleProfile cleanly through renderStyleMarkdown and parseStyleMarkdown", () => {
    const original = StyleProfileSchema.parse({
      ownerName: "张三",
      language: "简体中文",
      tone: "直接、务实、先给结论",
      maxReplySentences: 4,
      signOff: "",
      replyRules: [
        "纯寒暄消息跳过不建草稿。",
        "不确定的排期先说确认后同步。",
      ],
      glossary: {
        DoIP: "Diagnostics over IP | 车载以太网诊断协议",
        OTA: "Over-The-Air 远程升级",
      },
      contactPreferences: {
        "架构组群": "直接给结论和 Gerrit 链接",
      },
    });

    const md = renderStyleMarkdown(original);
    const parsed = parseStyleMarkdown(md);
    expect(parsed).toEqual(original);
  });

  it("bootstraps STYLE.md with defaults on first load and respects subsequent manual edits", () => {
    const home = makeTmpHome();
    const paths = resolveAssistantPaths(home);
    const mem = new MemoryFiles(paths);

    expect(fs.existsSync(paths.stylePath)).toBe(false);
    const firstLoad = mem.loadStyleProfile();
    expect(firstLoad.language).toBe("简体中文");
    expect(fs.existsSync(paths.stylePath)).toBe(true);

    // Save customized profile then simulate user hand-editing STYLE.md
    mem.saveStyleProfile(
      StyleProfileSchema.parse({
        ownerName: "测试用户",
        tone: "原始语气",
        glossary: { CAN: "Controller Area Network" },
      }),
    );

    const editedMd = fs
      .readFileSync(paths.stylePath, "utf8")
      .replace("原始语气", "极简、克制、工程化");
    fs.writeFileSync(paths.stylePath, editedMd, "utf8");

    const reloaded = mem.loadStyleProfile();
    expect(reloaded.tone).toBe("极简、克制、工程化");
    expect(reloaded.glossary.CAN).toBe("Controller Area Network");
  });

  it("writes human-readable local Markdown files for projects and INDEX.md", () => {
    const home = makeTmpHome();
    const paths = resolveAssistantPaths(home);
    const mem = new MemoryFiles(paths);

    const p1 = mem.writeProjectBriefMarkdown("ALPHA/SIP", "# ALPHA/SIP 活文档\n\n最新基线 v2.1");
    const idx = mem.writeProjectIndexMarkdown("# 项目总览\n- ALPHA/SIP");

    expect(fs.existsSync(p1)).toBe(true);
    expect(path.basename(p1)).toBe("ALPHA_SIP.md");
    expect(fs.existsSync(idx)).toBe(true);
    expect(mem.listProjectMarkdownFiles()).toEqual([p1]);

    // Collapses spaces and path separators cleanly without consecutive or leading/trailing underscores
    expect(sanitizeProjectFileName("  Project A / B  ")).toBe("Project_A_B");
    expect(sanitizeProjectFileName("Tag  With   Spaces")).toBe("Tag_With_Spaces");
    expect(sanitizeProjectFileName("///   ")).toBe("project");
  });

  it("bootstraps STYLE.md with ownerName only when missing and never overwrites existing STYLE.md", () => {
    const home = makeTmpHome();
    const paths = resolveAssistantPaths(home);
    const mem = new MemoryFiles(paths);

    expect(mem.bootstrapStyleIfMissing("Demo User")).toBe(true);
    expect(mem.loadStyleProfile().ownerName).toBe("Demo User");

    // Subsequent calls must not overwrite existing STYLE.md
    expect(mem.bootstrapStyleIfMissing("Another Name")).toBe(false);
    expect(mem.loadStyleProfile().ownerName).toBe("Demo User");
  });

  it("upserts monthly daily/YYYY-MM.md newest-first, refreshes existing date in place, and preserves manual edits", () => {
    const home = makeTmpHome();
    const paths = resolveAssistantPaths(home);
    const mem = new MemoryFiles(paths);

    const rNov = mem.upsertDailyRecap({
      dateLabel: "2026-11-30",
      items: [{ topic: "月度收尾", detail: "完成 11 月里程碑收尾" }],
    });
    expect(rNov.action).toBe("inserted");
    expect(rNov.filePath).toBe(path.join(paths.dailyDir, "2026-11.md"));

    const r1 = mem.upsertDailyRecap({
      dateLabel: "2026-12-24",
      items: [
        { topic: "构建排查", detail: "排查构建失败并与 QA 对齐提测节奏" },
      ],
    });
    expect(r1.action).toBe("inserted");
    expect(r1.filePath).toBe(path.join(paths.dailyDir, "2026-12.md"));

    // Manually edit 2026-12-24 entry in daily/2026-12.md
    const edited = mem
      .readDailyMarkdown("2026-12")
      .replace("排查构建失败", "排查构建失败（已手动补充原因）");
    fs.writeFileSync(r1.filePath, edited, "utf8");

    const r2 = mem.upsertDailyRecap({
      dateLabel: "2026-12-26",
      items: [{ topic: "接口评审", detail: "完成接口评审" }],
    });
    expect(r2.action).toBe("inserted");

    const r3 = mem.upsertDailyRecap({
      dateLabel: "2026-12-25",
      items: [
        { topic: "诊断补丁", detail: "合并诊断补丁" },
        { topic: "周会", detail: "参加周会" },
      ],
    });
    expect(r3.action).toBe("inserted");

    const r4 = mem.upsertDailyRecap({
      dateLabel: "2026-12-25",
      items: [{ topic: "诊断补丁", detail: "合并诊断补丁并验证回归" }],
    });
    expect(r4.action).toBe("updated");

    expect(mem.listDailyMarkdownFiles()).toEqual([
      path.join(paths.dailyDir, "2026-12.md"),
      path.join(paths.dailyDir, "2026-11.md"),
    ]);

    const parsed = parseDailyRecapMarkdown(mem.readDailyMarkdown("2026-12"));
    expect(parsed.sections.map((s) => s.date)).toEqual(["2026-12-26", "2026-12-25", "2026-12-24"]);
    expect(parsed.sections[1]!.body).toContain("**诊断补丁**：合并诊断补丁并验证回归");
    expect(parsed.sections[1]!.body).not.toContain("参加周会");
    expect(parsed.sections[2]!.body).toContain("已手动补充原因");

    const skipped = upsertDailyRecapMarkdown(mem.readDailyMarkdown("2026-12"), {
      dateLabel: "2026-12-27",
      items: [],
    });
    expect(skipped.action).toBe("skipped_empty");
  });

  it("queries daily/YYYY-MM.md across month boundaries by days, date range, month, and keywords", () => {
    const home = makeTmpHome();
    const paths = resolveAssistantPaths(home);
    const mem = new MemoryFiles(paths);

    mem.upsertDailyRecap({
      dateLabel: "2026-11-28",
      items: [{ topic: "接口评审", detail: "与测试组评审诊断接口字段" }],
    });
    mem.upsertDailyRecap({
      dateLabel: "2026-11-30",
      items: [{ topic: "版本封板", detail: "确认 DoIP 网关版本封板节奏" }],
    });
    mem.upsertDailyRecap({
      dateLabel: "2026-12-01",
      items: [{ topic: "日志排查", detail: "排查 OTA 刷写超时问题" }],
    });
    mem.upsertDailyRecap({
      dateLabel: "2026-12-02",
      items: [{ topic: "周例会", detail: "参加架构例会同步 DoIP 回归结果" }],
    });

    // Cross-month lookback at start of month: 2026-12-02 with days=4 => 2026-11-29..2026-12-02
    const recent = mem.queryDailyRecap({
      days: 4,
      timezone: "Asia/Shanghai",
      now: new Date("2026-12-02T10:00:00+08:00"),
    });
    expect(recent.sections.map((s) => s.date)).toEqual(["2026-12-02", "2026-12-01", "2026-11-30"]);
    expect(recent.scannedMonths).toEqual(["2026-12", "2026-11"]);
    expect(recent.markdown).toContain("## 2026-11-30");

    // Multi-token case-insensitive keyword search across all months
    const byQuery = mem.queryDailyRecap({ query: "doip 回归" });
    expect(byQuery.sections.map((s) => s.date)).toEqual(["2026-12-02"]);
    expect(byQuery.totalMatched).toBe(1);

    // Explicit month filter & date range filter
    const novOnly = mem.queryDailyRecap({ month: "2026-11" });
    expect(novOnly.sections.map((s) => s.date)).toEqual(["2026-11-30", "2026-11-28"]);

    const ranged = mem.queryDailyRecap({ sinceDate: "2026-11-30", untilDate: "2026-12-01", limit: 1 });
    expect(ranged.totalMatched).toBe(2);
    expect(ranged.sections.map((s) => s.date)).toEqual(["2026-12-01"]);
  });

  it("preserves legitimate STYLE.md glossary/contact entries containing '暂无' during round-trip", () => {
    const home = makeTmpHome();
    const paths = resolveAssistantPaths(home);
    const mem = new MemoryFiles(paths);
    const profile = mem.loadStyleProfile();
    profile.glossary.TBD = "暂无明确结论，待评审确认";
    profile.contactPreferences["测试组"] = "暂无固定模板，直接列缺陷单号";
    mem.saveStyleProfile(profile);

    const reloaded = mem.loadStyleProfile();
    expect(reloaded.glossary.TBD).toBe("暂无明确结论，待评审确认");
    expect(reloaded.contactPreferences["测试组"]).toBe("暂无固定模板，直接列缺陷单号");
  });
});
