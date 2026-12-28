import { z } from "zod";

export const ActiveHoursSchema = z.object({
  enabled: z.boolean().default(false),
  /** HH:mm (24h), inclusive */
  start: z.string().regex(/^\d{2}:\d{2}$/).default("08:30"),
  /** HH:mm (24h), exclusive */
  end: z.string().regex(/^\d{2}:\d{2}$/).default("22:00"),
  weekdaysOnly: z.boolean().default(false),
});

export type ActiveHoursConfig = z.infer<typeof ActiveHoursSchema>;

export const LocalCodebaseSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  keywords: z.array(z.string()).default([]),
  description: z.string().default(""),
});

export type LocalCodebaseConfig = z.infer<typeof LocalCodebaseSchema>;

export const FeishuWikiSourceSchema = z.object({
  name: z.string().min(1),
  profile: z.string().default("default"),
  spaceId: z.string().default(""),
  keywords: z.array(z.string()).default([]),
  description: z.string().default(""),
});

export type FeishuWikiSourceConfig = z.infer<typeof FeishuWikiSourceSchema>;

export const InboxModuleSchema = z.object({
  enabled: z.boolean().default(true),
  pollIntervalSeconds: z.number().int().min(15).max(3600).default(60),
  /** Wait window in seconds before triaging a very fresh P2P message so multi-message bursts are batched into one card */
  debounceSeconds: z.number().int().min(0).max(120).default(20),
  includeAtAll: z.boolean().default(true),
  activeHours: ActiveHoursSchema.default(() => ActiveHoursSchema.parse({})),
});

export const FeedTagRuleSchema = z.object({
  project: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  includeBots: z.boolean().default(false),
});

export type FeedTagRule = z.infer<typeof FeedTagRuleSchema>;

export const ArchiveModuleSchema = z.object({
  enabled: z.boolean().default(true),
  syncCron: z.string().min(1).default("*/15 * * * *"),
  /** Minimum retention protection window in days; messages newer than this are never pruned */
  retentionDays: z.number().int().min(7).max(3650).default(180),
  /** Soft database size watermark in MB; expired messages older than retentionDays are only pruned when active DB usage exceeds this threshold */
  maxDbSizeMb: z.number().int().min(10).max(10240).default(400),
  /** Specific group chatIds (`oc_xxx`) to ignore even if present in a watched Feishu tag or shortcut */
  excludeChatIds: z.array(z.string()).default([]),
  /** Optional allowlist of Feishu Feed Tag names; empty means all non-excluded tags */
  includeTags: z.array(z.string()).default([]),
  /** Feishu Feed Tag names to ignore (e.g., personal/social tags) */
  excludeTags: z.array(z.string()).default([]),
  /** Optional per-tag overrides mapping Feishu tag name -> { project, enabled, includeBots } */
  tagRules: z.record(z.string(), FeedTagRuleSchema).default({}),
  /** Also auto-include pinned Feishu shortcuts (置顶群) */
  includeShortcuts: z.boolean().default(false),
});

export type ArchiveModuleConfig = z.infer<typeof ArchiveModuleSchema>;

export const ProjectBriefTrackSchema = z.object({
  enabled: z.boolean().default(true),
});

export const PersonalRecapTrackSchema = z.object({
  enabled: z.boolean().default(true),
  includeMeetings: z.boolean().default(true),
});

export const DailyDigestModuleSchema = z.object({
  enabled: z.boolean().default(true),
  cron: z.string().min(1).default("0 22 * * *"),
  projectBrief: ProjectBriefTrackSchema.default(() => ProjectBriefTrackSchema.parse({})),
  personalRecap: PersonalRecapTrackSchema.default(() => PersonalRecapTrackSchema.parse({})),
});

export const StyleReviewModuleSchema = z.object({
  enabled: z.boolean().default(true),
  cron: z.string().min(1).default("0 14 * * 5"),
  lookbackDays: z.number().int().min(1).max(90).default(7),
});

export const BotChatModuleSchema = z.object({
  /** Enable bidirectional owner-only Feishu Bot DM listener (im.message.receive_v1) */
  enabled: z.boolean().default(true),
  /** Allow escalating complex Bot DM questions to a full L2 OpenCode research session */
  allowDeepResearch: z.boolean().default(true),
});

export type BotChatModuleConfig = z.infer<typeof BotChatModuleSchema>;

export const KnowledgeSourcesSchema = z.object({
  localCodebases: z.array(LocalCodebaseSchema).default([]),
  feishuWikis: z.array(FeishuWikiSourceSchema).default([]),
});

export const StyleProfileSchema = z.object({
  ownerName: z.string().default(""),
  language: z.string().default("简体中文"),
  tone: z
    .string()
    .default("简洁、直接、务实、不客套；先给结论或动作，再补充关键细节，符合日常飞书沟通习惯。"),
  maxReplySentences: z.number().int().min(1).max(20).default(3),
  replyRules: z.array(z.string()).default([
    "纯礼貌/已闭环消息（如“好的”“收到”“谢谢”“ok”）无需建回复草稿，跳过即可。",
    "技术排查或需求澄清类消息，优先明确当前结论、阻塞点或预计反馈时间，不编造未核实的技术细节。",
    "不确定能否立即承诺的排期或变更，用“我先看下/确认下，晚点同步”类稳妥措辞。",
    "群内回复直接切入重点，避免长篇大论和邮件式敬语。",
  ]),
  glossary: z.record(z.string(), z.string()).default({}),
  contactPreferences: z.record(z.string(), z.string()).default({}),
  signOff: z.string().default(""),
});

export const PersonalMemorySchema = z.object({
  /** Owner's role, domain, and durable focus areas (concise bullets) */
  roleAndFocus: z.array(z.string()).default([]),
  /** Key collaborators / stakeholders -> role & collaboration context */
  people: z.record(z.string(), z.string()).default({}),
  /** Explicit low-signal / noise topics or message patterns the user wants skipped */
  ignorePatterns: z.array(z.string()).default([]),
});

export const AssistantPermissionsSchema = z.object({
  /**
   * Permission mode for the unified `feishu-assistant` agent:
   * - "open" (default): keeps research tools (shell/git/gerrit/jira/read/etc.) unrestricted so code review & lookups work smoothly.
   * - "readonly": denies file mutations (edit) while still allowing read/shell/lookups.
   * - "custom": applies denyActions / allowedExternalDirectories / denyShellPatterns explicitly.
   */
  mode: z.enum(["open", "readonly", "custom"]).default("open"),
  denyActions: z.array(z.string()).default([]),
  allowedExternalDirectories: z.array(z.string()).default([]),
  denyShellPatterns: z.array(z.string()).default([]),
});

export const SecurityConfigSchema = z.object({
  permissions: AssistantPermissionsSchema.default(() => AssistantPermissionsSchema.parse({})),
});

export const LarkConfigSchema = z.object({
  cliPath: z.string().optional(),
  defaultProfile: z.string().default("default"),
});

export const RuntimeConfigSchema = z.object({
  /** Optional directory where background L2 sessions are created; defaults to user home directory (~, OpenCode's default project) */
  sessionDirectory: z.string().optional(),
  /** Optional model override for heavy L2 sessions, written as "providerID/modelID" or "providerID/modelID#variant" */
  model: z.string().optional(),
  /** Optional faster model override for L1 stateless generation (digest, style, quick triage) */
  fastModel: z.string().optional(),
  /** Send native push notifications to the OpenCode Mobile App */
  mobilePush: z.boolean().default(true),
  /** Whether to auto-start background scheduler & event listeners on plugin load */
  autoStart: z.boolean().default(true),
});

export const AssistantConfigSchema = z.object({
  timezone: z.string().min(1).default("Asia/Shanghai"),
  lark: LarkConfigSchema.default(() => LarkConfigSchema.parse({})),
  modules: z
    .object({
      inbox: InboxModuleSchema.default(() => InboxModuleSchema.parse({})),
      archive: ArchiveModuleSchema.default(() => ArchiveModuleSchema.parse({})),
      dailyDigest: DailyDigestModuleSchema.default(() => DailyDigestModuleSchema.parse({})),
      styleReview: StyleReviewModuleSchema.default(() => StyleReviewModuleSchema.parse({})),
      botChat: BotChatModuleSchema.default(() => BotChatModuleSchema.parse({})),
    })
    .default(() => ({
      inbox: InboxModuleSchema.parse({}),
      archive: ArchiveModuleSchema.parse({}),
      dailyDigest: DailyDigestModuleSchema.parse({}),
      styleReview: StyleReviewModuleSchema.parse({}),
      botChat: BotChatModuleSchema.parse({}),
    })),
  knowledgeSources: KnowledgeSourcesSchema.default(() => KnowledgeSourcesSchema.parse({})),
  security: SecurityConfigSchema.default(() => SecurityConfigSchema.parse({})),
  runtime: RuntimeConfigSchema.default(() => RuntimeConfigSchema.parse({})),
});

export type AssistantConfig = z.infer<typeof AssistantConfigSchema>;
export type StyleProfile = z.infer<typeof StyleProfileSchema>;
export type PersonalMemory = z.infer<typeof PersonalMemorySchema>;
export type KnowledgeSources = z.infer<typeof KnowledgeSourcesSchema>;
export type AssistantPermissionsConfig = z.infer<typeof AssistantPermissionsSchema>;

export function createDefaultConfig(): AssistantConfig {
  return AssistantConfigSchema.parse({});
}

export function createDefaultStyleProfile(): StyleProfile {
  return StyleProfileSchema.parse({});
}

export function createDefaultPersonalMemory(): PersonalMemory {
  return PersonalMemorySchema.parse({});
}
