import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AssistantConfigSchema,
  createDefaultConfig,
  type AssistantConfig,
} from "./schema.js";

export interface AssistantPaths {
  homeDir: string;
  configPath: string;
  dbPath: string;
  stylePath: string;
  knowledgePath: string;
  dailyDir: string;
  projectsDir: string;
}

export function resolveHomeDir(overrideHomeDir?: string): string {
  const raw =
    overrideHomeDir?.trim() ||
    process.env.FEISHU_ASSISTANT_HOME?.trim() ||
    path.join(os.homedir(), ".config", "opencode-feishu-assistant");
  if (raw.startsWith("~/")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

export function resolveAssistantPaths(overrideHomeDir?: string): AssistantPaths {
  const homeDir = resolveHomeDir(overrideHomeDir);
  return {
    homeDir,
    configPath: path.join(homeDir, "config.json"),
    dbPath: path.join(homeDir, "assistant.db"),
    stylePath: path.join(homeDir, "STYLE.md"),
    knowledgePath: path.join(homeDir, "KNOWLEDGE.md"),
    dailyDir: path.join(homeDir, "daily"),
    projectsDir: path.join(homeDir, "projects"),
  };
}

export class ConfigStore {
  readonly paths: AssistantPaths;

  constructor(overrideHomeDir?: string) {
    this.paths = resolveAssistantPaths(overrideHomeDir);
  }

  exists(): boolean {
    return fs.existsSync(this.paths.configPath);
  }

  ensureHomeDir(): void {
    fs.mkdirSync(this.paths.homeDir, { recursive: true });
  }

  load(): AssistantConfig {
    if (!fs.existsSync(this.paths.configPath)) {
      return createDefaultConfig();
    }
    const rawText = fs.readFileSync(this.paths.configPath, "utf8");
    const parsed: unknown = JSON.parse(rawText);
    return AssistantConfigSchema.parse(parsed);
  }

  save(config: AssistantConfig): AssistantConfig {
    const validated = AssistantConfigSchema.parse(config);
    this.ensureHomeDir();
    const tmpPath = `${this.paths.configPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, this.paths.configPath);
    return validated;
  }

  update(mutator: (current: AssistantConfig) => AssistantConfig | void): AssistantConfig {
    const current = this.load();
    const clone = structuredClone(current);
    const next = mutator(clone) ?? clone;
    return this.save(next);
  }
}
