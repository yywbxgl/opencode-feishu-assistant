import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StyleProfileSchema } from "../src/config/schema.js";
import { resolveAssistantPaths } from "../src/config/store.js";
import {
  MemoryFiles,
  parseStyleMarkdown,
  renderStyleMarkdown,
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

  it("bootstraps STYLE.md from config fallback and respects subsequent manual edits", () => {
    const home = makeTmpHome();
    const paths = resolveAssistantPaths(home);
    const mem = new MemoryFiles(paths);

    const initial = StyleProfileSchema.parse({
      ownerName: "测试用户",
      tone: "原始语气",
      glossary: { CAN: "Controller Area Network" },
    });

    expect(fs.existsSync(paths.stylePath)).toBe(false);
    const firstLoad = mem.loadStyleProfile(initial);
    expect(firstLoad.tone).toBe("原始语气");
    expect(fs.existsSync(paths.stylePath)).toBe(true);

    // Simulate user hand-editing STYLE.md
    const editedMd = fs
      .readFileSync(paths.stylePath, "utf8")
      .replace("原始语气", "极简、克制、工程化");
    fs.writeFileSync(paths.stylePath, editedMd, "utf8");

    const reloaded = mem.loadStyleProfile(initial);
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
});
