import { Plugin } from "@opencode/plugin";
import { acquireSharedRuntime } from "./core/coordinator.js";
import { registerFeishuAgents } from "./opencode/agents.js";
import { registerFeishuCommands } from "./opencode/commands.js";
import { createOpenCodeCognitiveRuntime } from "./opencode/launcher.js";
import { registerFeishuTools } from "./opencode/tools.js";

export type { AssistantConfig, StyleProfile } from "./config/schema.js";
export {
  AssistantConfigSchema,
  createDefaultConfig,
  createDefaultStyleProfile,
  StyleProfileSchema,
} from "./config/schema.js";
export { ConfigStore, resolveAssistantPaths, resolveHomeDir } from "./config/store.js";
export { BotMessageRouter, normalizeBotMessageEvent } from "./core/bot-router.js";
export { CardActionRouter, normalizeCardEvent, resolveCardActionKey } from "./core/card-router.js";
export { validateFeishuCard20 } from "./core/card-validator.js";
export {
  buildAtAllNoticeCard,
  buildPendingApprovalCard,
  buildPersonalRecapCard,
  buildProjectEveningBriefCard,
  buildResolvedDraftCard,
  buildResolvedStyleProposalCard,
  buildStyleProposalCard,
} from "./core/card-templates.js";
export type {
  ProjectEveningItem,
  ProjectEveningUpdate,
  ResolvedStyleProposalCardOptions,
  StyleProposalCardChange,
} from "./core/card-templates.js";
export {
  extractJsonFromText,
  runStructuredGeneration,
  wrapLegacyLauncher,
  wrapUntrustedData,
} from "./core/cognition.js";
export type { CognitiveRuntime, SessionLauncher } from "./core/cognition.js";
export { acquireSharedRuntime } from "./core/coordinator.js";
export { LarkCliClient, LarkCliError } from "./core/lark-client.js";
export {
  formatPersonalRecapItem,
  MemoryFiles,
  parseDailyRecapMarkdown,
  parseStyleMarkdown,
  renderDailyRecapBody,
  renderStyleMarkdown,
  sanitizeProjectFileName,
  upsertDailyRecapMarkdown,
} from "./core/memory-files.js";
export type {
  DailyRecapQueryOptions,
  DailyRecapQueryResult,
  DailyRecapSection,
  PersonalRecapItem,
} from "./core/memory-files.js";
export { AssistantScheduler, isWithinActiveHours } from "./core/scheduler.js";
export { openSqliteDatabase } from "./core/sqlite.js";
export { AssistantStorage } from "./core/storage.js";
export { isBotSender, isNoiseMessage } from "./modules/archive/filters.js";
export { ArchiveService, parseFeedTagMeta } from "./modules/archive/service.js";
export { BotChatService } from "./modules/bot-chat/service.js";
export {
  collectPersonalDayEvidence,
  deliverPersonalRecapCard,
  getTargetDateWindow,
} from "./modules/daily-digest/personal-recap.js";
export {
  mergeProjectBrief,
  parseProjectBriefPayload,
  ProjectBriefPatchSchema,
  renderProjectBriefMarkdown,
  renderProjectIndexMarkdown,
} from "./modules/daily-digest/project-briefs.js";
export { DailyDigestService } from "./modules/daily-digest/service.js";
export {
  buildTriageSessionTitle,
  conversationBatchKey,
  groupDirectMessagesByConversation,
  hasSelfReplyAfter,
  isAtAllOnly,
  normalizeIncomingMessage,
} from "./modules/inbox/filters.js";
export { buildTriagePrompt } from "./modules/inbox/prompt.js";
export { InboxL1DecisionSchema, InboxService } from "./modules/inbox/service.js";
export {
  extractCandidateGlossaryTerms,
  StyleChangeSchema,
  StyleReviewService,
} from "./modules/style-review/service.js";
export {
  formatSmokeReportText,
  makeSmokeDraftRecord,
  SmokeTestService,
} from "./modules/smoke/service.js";
export type {
  SmokeStepResult,
  SmokeStepStatus,
  SmokeTestOptions,
  SmokeTestReport,
} from "./modules/smoke/service.js";
export {
  ensureFeishuGuardrailPermissions,
  FEISHU_ASSISTANT_AGENT,
  FEISHU_ASSISTANT_DEFAULT_PERMISSIONS,
  registerFeishuAgents,
} from "./opencode/agents.js";
export type { AgentPermissionRule } from "./opencode/agents.js";
export {
  createOpenCodeCognitiveRuntime,
  createOpenCodeSessionLauncher,
  parseModelRef,
  resolveSessionDirectory,
} from "./opencode/launcher.js";
export { BackgroundSessionMonitor } from "./opencode/session-monitor.js";

export default Plugin.define({
  id: "opencode-feishu-assistant",
  async setup(ctx) {
    const homeDir = typeof ctx.options.homeDir === "string" ? ctx.options.homeDir : undefined;
    const { runtime, release } = acquireSharedRuntime(homeDir);
    const config = runtime.getConfig();

    const cognition = createOpenCodeCognitiveRuntime(ctx, {
      monitor: runtime.sessionMonitor,
      getConfig: () => runtime.getConfig(),
    });
    const detachLocation = runtime.attachLocationContext(ctx, cognition);

    await registerFeishuAgents(ctx);
    await registerFeishuTools(ctx, runtime);
    await registerFeishuCommands(ctx, runtime);

    runtime.logger.info("Plugin initialized for location", {
      directory: ctx.location.directory,
      homeDir: runtime.configStore.paths.homeDir,
      autoStart: config.runtime.autoStart,
      statelessReady: cognition.hasStatelessGeneration(),
      botChatEnabled: config.modules.botChat.enabled,
    });

    if (config.runtime.autoStart) {
      void runtime.startBackgroundIfLeader();
    }

    return () => {
      detachLocation();
      release();
    };
  },
});
