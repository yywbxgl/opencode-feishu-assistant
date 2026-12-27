import { z } from "zod";

export const ActiveHoursSchema = z.object({
  enabled: z.boolean().default(false),
  timezone: z.string().min(1).default("Asia/Shanghai"),
  /** HH:mm (24h), inclusive */
  start: z.string().regex(/^\d{2}:\d{2}$/).default("08:30"),
  /** HH:mm (24h), exclusive */
  end: z.string().regex(/^\d{2}:\d{2}$/).default("22:00"),
  weekdaysOnly: z.boolean().default(false),
});

export type ActiveHoursConfig = z.infer<typeof ActiveHoursSchema>;

export const ChatTierSchema = z.enum(["P0", "P1", "P2"]);
export type ChatTier = z.infer<typeof ChatTierSchema>;

export const WatchedChatSchema = z.object({
  chatId: z.string().min(3),
  name: z.string().min(1),
  tier: ChatTierSchema.default("P1"),
  project: z.string().default(""),
  keywords: z.array(z.string()).default([]),
  enabled: z.boolean().default(true),
  includeBots: z.boolean().default(false),
  note: z.string().default(""),
});

export type WatchedChatConfig = z.infer<typeof WatchedChatSchema>;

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
  lookbackMinutes: z.number().int().min(1).max(10080).default(5),
  /** Safety lookback overlap subtracted from saved poll cursor to cover Feishu search indexing lag */
  cursorOverlapSeconds: z.number().int().min(0).max(1800).default(180),
  includeP2p: z.boolean().default(true),
  includeAtMe: z.boolean().default(true),
  includeAtAll: z.boolean().default(true),
  includeBots: z.boolean().default(false),
  skipReadByMe: z.boolean().default(true),
  skipRepliedByMe: z.boolean().default(true),
  maxMessagesPerPoll: z.number().int().min(1).max(50).default(10),
  activeHours: ActiveHoursSchema.default(() => ActiveHoursSchema.parse({})),
});

export const FeedTagRuleSchema = z.object({
  project: z.string().min(1).optional(),
  tier: ChatTierSchema.optional(),
  enabled: z.boolean().default(true),
  includeBots: z.boolean().default(false),
});

export type FeedTagRule = z.infer<typeof FeedTagRuleSchema>;

export const FeedTagsArchiveSchema = z.object({
  /** Automatically discover watched groups from Feishu Feed Groups (会话标签) */
  enabled: z.boolean().default(true),
  /** Default tier for discovered tags without an explicit rule or [P0]/[P1] prefix */
  defaultTier: ChatTierSchema.default("P1"),
  /** Optional allowlist of tag names; empty means all non-excluded Feishu tags */
  includeTags: z.array(z.string()).default([]),
  /** Tag names to ignore (e.g., personal/social tags) */
  excludeTags: z.array(z.string()).default([]),
  /** Optional per-tag overrides mapping Feishu tag name -> { project, tier, enabled, includeBots } */
  tagRules: z.record(z.string(), FeedTagRuleSchema).default({}),
  /** Also auto-include pinned Feishu shortcuts (置顶群) as P0 chats */
  includeShortcuts: z.boolean().default(false),
});

export type FeedTagsArchiveConfig = z.infer<typeof FeedTagsArchiveSchema>;

export const ArchiveModuleSchema = z.object({
  enabled: z.boolean().default(false),
  syncCron: z.string().min(1).default("*/15 * * * *"),
  timezone: z.string().min(1).default("Asia/Shanghai"),
  syncTiers: z.array(ChatTierSchema).default(["P0", "P1"]),
  maxPagesPerChat: z.number().int().min(1).max(20).default(3),
  retentionDays: z.number().int().min(7).max(365).default(60),
  initialLookbackHours: z.number().int().min(1).max(720).default(72),
  noiseFilterEnabled: z.boolean().default(true),
  feedTags: FeedTagsArchiveSchema.default(() => FeedTagsArchiveSchema.parse({})),
  /** Optional manual overrides / extra chats (takes precedence over feedTags by chatId) */
  watchedChats: z.array(WatchedChatSchema).default([]),
});

export const ProjectBriefTrackSchema = z.object({
  enabled: z.boolean().default(true),
  wikiProfile: z.string().default("default"),
  parentNodeToken: z.string().default(""),
  parentUrl: z.string().default(""),
  parentTitle: z.string().default("AI-gen-项目"),
  /** Push an independent Feishu Card 2.0 evening project brief */
  pushEveningCard: z.boolean().default(true),
  fallbackDays: z.number().int().min(1).max(30).default(7),
  maxMessagesPerProject: z.number().int().min(10).max(500).default(200),
});

export const PersonalRecapTrackSchema = z.object({
  enabled: z.boolean().default(true),
  /** Target Feishu Wiki/Docx URL for incremental newest-first daily recap archive */
  archiveDocUrl: z.string().default(""),
  archiveDocProfile: z.string().default("default"),
  /** Push an independent Feishu Markdown recap message (separate from project brief card) */
  pushMarkdownMessage: z.boolean().default(true),
  includeMeetings: z.boolean().default(true),
  excludeSelfChat: z.boolean().default(true),
});

export const DailyDigestModuleSchema = z.object({
  enabled: z.boolean().default(false),
  cron: z.string().min(1).default("0 22 * * *"),
  timezone: z.string().min(1).default("Asia/Shanghai"),
  projectBrief: ProjectBriefTrackSchema.default(() => ProjectBriefTrackSchema.parse({})),
  personalRecap: PersonalRecapTrackSchema.default(() => PersonalRecapTrackSchema.parse({})),
});

export const StyleReviewModuleSchema = z.object({
  enabled: z.boolean().default(false),
  cron: z.string().min(1).default("0 14 * * 5"),
  timezone: z.string().min(1).default("Asia/Shanghai"),
  lookbackDays: z.number().int().min(1).max(90).default(7),
  pageLimit: z.number().int().min(1).max(20).default(4),
  minEffectiveMessages: z.number().int().min(1).max(100).default(5),
});

export const BotChatModuleSchema = z.object({
  /** Enable bidirectional owner-only Feishu Bot DM listener (im.message.receive_v1) */
  enabled: z.boolean().default(true),
  /** Allow escalating complex Bot DM questions to a full L2 OpenCode research session */
  allowDeepResearch: z.boolean().default(true),
  /** Max local archive search hits injected into L1 Bot DM Q&A context */
  maxArchiveHits: z.number().int().min(1).max(30).default(10),
});

export type BotChatModuleConfig = z.infer<typeof BotChatModuleSchema>;

export const KnowledgeSourcesSchema = z.object({
  autoResearchEnabled: z.boolean().default(true),
  maxConcurrentSubagents: z.number().int().min(1).max(10).default(3),
  localCodebases: z.array(LocalCodebaseSchema).default([]),
  feishuWikis: z.array(FeishuWikiSourceSchema).default([]),
  externalHints: z.array(z.string()).default([]),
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
  promptInjectionGuard: z.boolean().default(true),
});

export const LarkConfigSchema = z.object({
  cliPath: z.string().optional(),
  defaultProfile: z.string().default("default"),
  timeoutMs: z.number().int().min(5000).max(300000).default(45000),
  retryTransientTimeouts: z.boolean().default(true),
});

export const MobilePushConfigSchema = z.object({
  /** Send native push notifications to the OpenCode Mobile App */
  enabled: z.boolean().default(true),
  /** Push to phone when an L2 deep-research triage session is spawned */
  notifyOnDeepTriage: z.boolean().default(true),
  /** Push high-attention alert to phone when a background session waits for permission */
  notifyOnPermissionAsk: z.boolean().default(true),
});

export type MobilePushConfig = z.infer<typeof MobilePushConfigSchema>;

export const RuntimeConfigSchema = z.object({
  /** Optional directory where background L2 sessions are created; defaults to plugin location */
  sessionDirectory: z.string().optional(),
  /** Optional model override for heavy L2 sessions, written as "providerID/modelID" or "providerID/modelID#variant" */
  model: z.string().optional(),
  /** Optional faster model override for L1 stateless generation (digest, style, quick triage) */
  fastModel: z.string().optional(),
  /**
   * Cognitive execution strategy:
   * - "auto" (default): L1 stateless generation for digest/style/quick triage + L2 sessions only for deep research
   * - "session": legacy mode that always spawns full OpenCode sessions
   */
  cognitionMode: z.enum(["auto", "session"]).default("auto"),
  /** Use L1 pre-triage to skip pure acks, fast-draft simple replies, and only escalate complex lookups to L2 */
  smartInboxRouting: z.boolean().default(true),
  mobilePush: MobilePushConfigSchema.default(() => MobilePushConfigSchema.parse({})),
  /** Whether to auto-start background scheduler & event listeners on plugin load */
  autoStart: z.boolean().default(true),
});

export const AssistantConfigSchema = z.object({
  version: z.literal(2).default(2),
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
  styleProfile: StyleProfileSchema.default(() => StyleProfileSchema.parse({})),
  security: SecurityConfigSchema.default(() => SecurityConfigSchema.parse({})),
  runtime: RuntimeConfigSchema.default(() => RuntimeConfigSchema.parse({})),
});

export type AssistantConfig = z.infer<typeof AssistantConfigSchema>;
export type StyleProfile = z.infer<typeof StyleProfileSchema>;
export type KnowledgeSources = z.infer<typeof KnowledgeSourcesSchema>;
export type AssistantPermissionsConfig = z.infer<typeof AssistantPermissionsSchema>;

export function createDefaultConfig(): AssistantConfig {
  return AssistantConfigSchema.parse({});
}
