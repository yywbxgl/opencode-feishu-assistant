import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PersonalMemorySchema, StyleProfileSchema } from "../src/config/schema.js";
import { resolveAssistantPaths } from "../src/config/store.js";
import {
  MemoryFiles,
  parseDailyRecapMarkdown,
  parsePersonalMemoryMarkdown,
  parseStyleMarkdown,
  renderPersonalMemoryMarkdown,
  renderStyleMarkdown,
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
  });

  it("upserts monthly daily/YYYY-MM.md newest-first, refreshes existing date in place, and preserves manual edits", () => {
    const home = makeTmpHome();
    const paths = resolveAssistantPaths(home);
    const mem = new MemoryFiles(paths);

    const rNov = mem.upsertDailyRecap({
      dateLabel: "2026-11-30",
      workItems: ["完成 11 月里程碑收尾"],
      communicationItems: [],
    });
    expect(rNov.action).toBe("inserted");
    expect(rNov.filePath).toBe(path.join(paths.dailyDir, "2026-11.md"));

    const r1 = mem.upsertDailyRecap({
      dateLabel: "2026-12-24",
      workItems: ["排查构建失败"],
      communicationItems: ["与 QA 对齐提测节奏"],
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
      workItems: ["完成接口评审"],
      communicationItems: [],
    });
    expect(r2.action).toBe("inserted");

    const r3 = mem.upsertDailyRecap({
      dateLabel: "2026-12-25",
      workItems: ["合并诊断补丁"],
      communicationItems: ["参加周会"],
    });
    expect(r3.action).toBe("inserted");

    const r4 = mem.upsertDailyRecap({
      dateLabel: "2026-12-25",
      workItems: ["合并诊断补丁并验证回归"],
      communicationItems: [],
    });
    expect(r4.action).toBe("updated");

    expect(mem.listDailyMarkdownFiles()).toEqual([
      path.join(paths.dailyDir, "2026-12.md"),
      path.join(paths.dailyDir, "2026-11.md"),
    ]);

    const parsed = parseDailyRecapMarkdown(mem.readDailyMarkdown("2026-12"));
    expect(parsed.sections.map((s) => s.date)).toEqual(["2026-12-26", "2026-12-25", "2026-12-24"]);
    expect(parsed.sections[1]!.body).toContain("合并诊断补丁并验证回归");
    expect(parsed.sections[1]!.body).not.toContain("参加周会");
    expect(parsed.sections[2]!.body).toContain("已手动补充原因");

    const skipped = upsertDailyRecapMarkdown(mem.readDailyMarkdown("2026-12"), {
      dateLabel: "2026-12-27",
      workItems: [],
      communicationItems: [],
    });
    expect(skipped.action).toBe("skipped_empty");
  });

  it("round-trips PersonalMemory through MEMORY.md and keeps prompt injection empty when unset", () => {
    const home = makeTmpHome();
    const paths = resolveAssistantPaths(home);
    const mem = new MemoryFiles(paths);

    // Loading without explicit bootstrap should not create an empty MEMORY.md or inject prompt noise
    expect(fs.existsSync(paths.memoryPath)).toBe(false);
    const empty = mem.loadPersonalMemory();
    expect(empty).toEqual({ roleAndFocus: [], people: {}, ignorePatterns: [] });
    expect(fs.existsSync(paths.memoryPath)).toBe(false);
    expect(mem.formatPersonalMemoryForPrompt()).toBe("");

    const sample = PersonalMemorySchema.parse({
      roleAndFocus: ["负责诊断中间件与 OTA 稳定性", "关注 DoIP 协议栈演进"],
      people: {
        "王工": "网关组负责人 | 联调接口人",
        "李总": "部门总监，汇报以结论和风险为主",
      },
      ignorePatterns: ["行政群接龙与拼车消息", "CI 定时构建例行播报"],
    });

    const md = renderPersonalMemoryMarkdown(sample);
    expect(parsePersonalMemoryMarkdown(md)).toEqual(sample);

    mem.savePersonalMemory(sample);
    expect(fs.existsSync(paths.memoryPath)).toBe(true);
    expect(mem.loadPersonalMemory()).toEqual(sample);

    const promptText = mem.formatPersonalMemoryForPrompt();
    expect(promptText).toContain("负责诊断中间件与 OTA 稳定性");
    expect(promptText).toContain("王工(网关组负责人 | 联调接口人)");
    expect(promptText).toContain("行政群接龙与拼车消息");
  });
});
