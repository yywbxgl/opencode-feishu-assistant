import { Plugin } from "@opencode/plugin";
import { acquireSharedRuntime } from "./core/coordinator.js";
import { registerFeishuAgents } from "./opencode/agents.js";
import { registerFeishuCommands } from "./opencode/commands.js";
import { createOpenCodeSessionLauncher } from "./opencode/launcher.js";
import { registerFeishuTools } from "./opencode/tools.js";

export type { AssistantConfig } from "./config/schema.js";
export { AssistantConfigSchema, createDefaultConfig } from "./config/schema.js";
export { ConfigStore, resolveAssistantPaths, resolveHomeDir } from "./config/store.js";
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
export { acquireSharedRuntime } from "./core/coordinator.js";
export { LarkCliClient, LarkCliError } from "./core/lark-client.js";
export { AssistantScheduler, isWithinActiveHours } from "./core/scheduler.js";
export { openSqliteDatabase } from "./core/sqlite.js";
export { AssistantStorage } from "./core/storage.js";
export { isBotSender, isNoiseMessage } from "./modules/archive/filters.js";
export { ArchiveService, parseFeedTagMeta } from "./modules/archive/service.js";
export {
  archivePersonalRecapToDoc,
  buildPersonalRecapXmlBody,
  collectPersonalDayEvidence,
  deliverPersonalRecapCard,
  getTargetDateWindow,
  parseDailyDocXml,
} from "./modules/daily-digest/personal-recap.js";
export {
  mergeProjectBrief,
  parseProjectBriefPayload,
  renderProjectBriefMarkdown,
  renderProjectIndexMarkdown,
} from "./modules/daily-digest/project-briefs.js";
export { DailyDigestService } from "./modules/daily-digest/service.js";
export {
  buildTriageSessionTitle,
  hasSelfReplyAfter,
  isAtAllOnly,
  normalizeIncomingMessage,
} from "./modules/inbox/filters.js";
export { buildTriagePrompt } from "./modules/inbox/prompt.js";
export { InboxService } from "./modules/inbox/service.js";
export {
  extractCandidateGlossaryTerms,
  StyleChangeSchema,
  StyleReviewService,
} from "./modules/style-review/service.js";
export { buildAssistantPermissions, FEISHU_ASSISTANT_AGENT } from "./opencode/agents.js";
export { parseModelRef } from "./opencode/launcher.js";
export { BackgroundSessionMonitor } from "./opencode/session-monitor.js";

export default Plugin.define({
  id: "opencode-feishu-assistant",
  async setup(ctx) {
    const homeDir = typeof ctx.options.homeDir === "string" ? ctx.options.homeDir : undefined;
    const { runtime, release } = acquireSharedRuntime(homeDir);
    const config = runtime.getConfig();

    runtime.setSessionLauncher(createOpenCodeSessionLauncher(ctx, runtime.sessionMonitor));
    runtime.sessionMonitor.attachOpenCodeEvents(ctx);

    await registerFeishuAgents(ctx, runtime);
    await registerFeishuTools(ctx, runtime);
    await registerFeishuCommands(ctx, runtime);

    runtime.logger.info("Plugin initialized for location", {
      directory: ctx.location.directory,
      homeDir: runtime.configStore.paths.homeDir,
      autoStart: config.runtime.autoStart,
    });

    if (config.runtime.autoStart) {
      void runtime.startBackgroundIfLeader();
    }

    return () => {
      release();
    };
  },
});
