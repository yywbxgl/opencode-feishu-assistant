import type { ConfigStore } from "../../config/store.js";
import {
  buildPersonalRecapCard,
  buildProjectEveningBriefCard,
} from "../../core/card-templates.js";
import type { LarkCliClient } from "../../core/lark-client.js";
import { createLogger, type Logger } from "../../core/logger.js";
import type { ArchivedChatMessage, AssistantStorage } from "../../core/storage.js";
import type { ArchiveService } from "../archive/service.js";
import type { SessionLauncher } from "../inbox/service.js";
import {
  archivePersonalRecapToDoc,
  collectPersonalDayEvidence,
  deliverPersonalRecapCard,
  getTargetDateWindow,
  type PersonalDayEvidence,
} from "./personal-recap.js";
import {
  mergeProjectBrief,
  parseProjectBriefPayload,
  renderProjectBriefMarkdown,
  renderProjectIndexMarkdown,
  type ProjectBriefPatch,
  type ProjectBriefPayload,
} from "./project-briefs.js";
import { buildDailyDigestPrompt } from "./prompt.js";

export interface ProjectDigestBundle {
  project: string;
  title: string;
  wikiUrl: string | null;
  sinceTime: string | null;
  newestMessageTime: string;
  newMessageCount: number;
  brief?: ProjectBriefPayload;
  messages?: ArchivedChatMessage[];
}

export class DailyDigestService {
  private readonly storage: AssistantStorage;
  private readonly lark: LarkCliClient;
  private readonly configStore: ConfigStore;
  private readonly archive: ArchiveService;
  private readonly logger: Logger;

  constructor(
    storage: AssistantStorage,
    lark: LarkCliClient,
    configStore: ConfigStore,
    archive: ArchiveService,
    opts?: { logger?: Logger },
  ) {
    this.storage = storage;
    this.lark = lark;
    this.configStore = configStore;
    this.archive = archive;
    this.logger = opts?.logger ?? createLogger("daily-digest");
  }

  getProjectDigestBundles(opts?: {
    projects?: string[];
    fallbackDays?: number;
    maxMessagesPerProject?: number;
    includeBrief?: boolean;
    includeMessages?: boolean;
  }): ProjectDigestBundle[] {
    const config = this.configStore.load();
    const pbCfg = config.modules.dailyDigest.projectBrief;
    const fallbackDays = opts?.fallbackDays ?? pbCfg.fallbackDays;
    const maxPerProject = opts?.maxMessagesPerProject ?? pbCfg.maxMessagesPerProject;

    // Discover known projects from both stored briefs and synced chat cursors
    const projectNames = new Set<string>();
    for (const b of this.storage.listProjectBriefs()) projectNames.add(b.project);
    for (const c of this.storage.listChatSyncCursors()) {
      if (c.project) projectNames.add(c.project);
    }

    const filterSet = opts?.projects?.length
      ? new Set(opts.projects.map((p) => p.toUpperCase()))
      : null;

    const fallbackSince = new Date(Date.now() - fallbackDays * 24 * 3600 * 1000).toISOString();
    const bundles: ProjectDigestBundle[] = [];

    for (const project of Array.from(projectNames).sort()) {
      if (filterSet && !filterSet.has(project.toUpperCase())) continue;
      const existing = this.storage.getProjectBrief(project);
      const sinceIso = existing?.lastDigestMessageTime ?? fallbackSince;

      const msgs = this.storage
        .searchArchiveMessages({
          project,
          sinceIso,
          includeNoise: false,
          limit: maxPerProject,
        })
        .reverse(); // chronological order for distillation

      const newestMessageTime = msgs.length > 0 ? msgs[msgs.length - 1]!.createTime : "";
      bundles.push({
        project,
        title: existing?.title ?? `${project} 项目活文档`,
        wikiUrl: existing?.wikiUrl ?? null,
        sinceTime: existing?.lastDigestMessageTime ?? null,
        newestMessageTime,
        newMessageCount: msgs.length,
        brief: opts?.includeBrief ? parseProjectBriefPayload(existing?.payloadJson) : undefined,
        messages: opts?.includeMessages ? msgs : undefined,
      });
    }

    return bundles;
  }

  async saveProjectBrief(params: {
    project: string;
    title?: string;
    patch: ProjectBriefPatch;
    lastDigestMessageTime?: string;
    syncWiki?: boolean;
    updateIndexPage?: boolean;
  }): Promise<{
    project: string;
    title: string;
    wikiUrl: string | null;
    wikiSynced: boolean;
  }> {
    const config = this.configStore.load();
    const pbCfg = config.modules.dailyDigest.projectBrief;
    const existing = this.storage.getProjectBrief(params.project);
    const currentPayload = parseProjectBriefPayload(existing?.payloadJson);
    const merged = mergeProjectBrief(currentPayload, params.patch);
    const title = params.title?.trim() || existing?.title || `${params.project} 项目活文档`;

    let wikiNodeToken = existing?.wikiNodeToken ?? null;
    let wikiUrl = existing?.wikiUrl ?? null;
    let wikiSynced = false;

    const saved = this.storage.upsertProjectBrief({
      project: params.project,
      title,
      payloadJson: JSON.stringify(merged),
      lastDigestMessageTime: params.lastDigestMessageTime ?? existing?.lastDigestMessageTime ?? null,
      wikiNodeToken,
      wikiUrl,
    });

    const shouldSyncWiki = (params.syncWiki ?? true) && Boolean(pbCfg.parentNodeToken || wikiUrl);
    if (shouldSyncWiki) {
      const md = renderProjectBriefMarkdown(params.project, title, merged, saved.updatedAt);
      try {
        if (wikiUrl || wikiNodeToken) {
          await this.lark.overwriteWikiMarkdownDoc({
            docRef: wikiUrl || wikiNodeToken!,
            markdown: md,
            profile: pbCfg.wikiProfile,
          });
          wikiSynced = true;
        } else if (pbCfg.parentNodeToken) {
          const created = await this.lark.createWikiMarkdownDoc({
            parentNodeToken: pbCfg.parentNodeToken,
            title,
            markdown: md,
            profile: pbCfg.wikiProfile,
          });
          const docInfo = (
            created.document && typeof created.document === "object" ? created.document : created
          ) as Record<string, unknown>;
          wikiNodeToken = docInfo.document_id
            ? String(docInfo.document_id)
            : docInfo.node_token
              ? String(docInfo.node_token)
              : null;
          wikiUrl = docInfo.url ? String(docInfo.url) : null;
          this.storage.upsertProjectBrief({
            project: params.project,
            title,
            payloadJson: JSON.stringify(merged),
            lastDigestMessageTime: saved.lastDigestMessageTime,
            wikiNodeToken,
            wikiUrl,
          });
          wikiSynced = true;
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.logger.warn("Failed to sync project brief to Feishu Wiki", {
          project: params.project,
          error: errMsg,
        });
        await this.lark.notifyOwnerError({
          scope: `项目活文档同步 Wiki 失败 (${params.project})`,
          message: errMsg,
          detail: "项目活文档已保存到本地数据库，但写入飞书 Wiki 失败。",
          dedupeKey: `wiki-sync-err:${params.project}`,
          cooldownMs: 30 * 60 * 1000,
        });
      }

      if (params.updateIndexPage && pbCfg.parentUrl) {
        try {
          const allBriefs = this.storage.listProjectBriefs().map((b) => ({
            project: b.project,
            title: b.title,
            wikiUrl: b.wikiUrl,
            updatedAt: b.updatedAt,
            baseline: parseProjectBriefPayload(b.payloadJson).currentBaseline,
          }));
          const indexMd = renderProjectIndexMarkdown(allBriefs);
          await this.lark.overwriteWikiMarkdownDoc({
            docRef: pbCfg.parentUrl,
            markdown: indexMd,
            profile: pbCfg.wikiProfile,
          });
        } catch (err) {
          this.logger.warn("Failed to refresh Wiki index page", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return { project: params.project, title, wikiUrl, wikiSynced };
  }

  /** Push Card 1: Independent Project Evening Brief Card 2.0 */
  async pushProjectEveningBrief(params: {
    dateLabel: string;
    projectUpdates: Array<{ project: string; summary: string; wikiUrl?: string }>;
    highlights?: string[];
  }): Promise<{ ok: boolean; messageId: string | null }> {
    const identity = await this.lark.getSelfIdentity();
    if (!identity.botAvailable) return { ok: false, messageId: null };

    const config = this.configStore.load();
    const card = buildProjectEveningBriefCard({
      dateLabel: params.dateLabel,
      projectUpdates: params.projectUpdates,
      highlights: params.highlights,
      wikiIndexUrl: config.modules.dailyDigest.projectBrief.parentUrl || undefined,
    });

    const sent = await this.lark.sendCardAsBot({
      userId: identity.openId,
      card,
      idempotencyKey: `project-evening-brief-${params.dateLabel}`,
    });
    return { ok: true, messageId: sent.message_id ? String(sent.message_id) : null };
  }

  async collectPersonalRecap(dateLabel?: string): Promise<PersonalDayEvidence> {
    const config = this.configStore.load();
    const digestCfg = config.modules.dailyDigest;
    return collectPersonalDayEvidence(this.lark, {
      dateLabel,
      timezone: digestCfg.timezone,
      includeMeetings: digestCfg.personalRecap.includeMeetings,
      excludeSelfChat: digestCfg.personalRecap.excludeSelfChat,
    });
  }

  /**
   * Push Card 2: Independent Personal Daily Recap Card 2.0 + deterministic newest-first
   * incremental archive into the configured personal daily Feishu document.
   */
  async pushPersonalRecap(params: {
    dateLabel: string;
    workItems: string[];
    communicationItems: string[];
    archiveToDoc?: boolean;
  }): Promise<{
    ok: boolean;
    messageId: string | null;
    archive: { ok: boolean; action: string; verified: boolean; docUrl: string } | null;
  }> {
    const config = this.configStore.load();
    const prCfg = config.modules.dailyDigest.personalRecap;
    const workItems = params.workItems.map((s) => s.trim()).filter(Boolean);
    const communicationItems = params.communicationItems.map((s) => s.trim()).filter(Boolean);

    if (workItems.length === 0 && communicationItems.length === 0) {
      return { ok: true, messageId: null, archive: null };
    }

    const cardRes = await deliverPersonalRecapCard(this.lark, {
      dateLabel: params.dateLabel,
      workItems,
      communicationItems,
      archiveDocUrl: prCfg.archiveDocUrl || undefined,
    });

    let archive: { ok: boolean; action: string; verified: boolean; docUrl: string } | null = null;
    if ((params.archiveToDoc ?? true) && prCfg.archiveDocUrl) {
      try {
        archive = await archivePersonalRecapToDoc(this.lark, {
          docUrl: prCfg.archiveDocUrl,
          profile: prCfg.archiveDocProfile,
          dateLabel: params.dateLabel,
          workItems,
          communicationItems,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.logger.warn("Failed to archive personal recap to Feishu doc", {
          dateLabel: params.dateLabel,
          error: errMsg,
        });
        await this.lark.notifyOwnerError({
          scope: `个人工作回顾文档归档失败 (${params.dateLabel})`,
          message: errMsg,
          detail: "个人晚报卡片已尝试推送，但写入个人日报飞书文档失败。",
          dedupeKey: `personal-doc-archive-err:${params.dateLabel}`,
          cooldownMs: 0,
        });
      }
    }

    return { ok: cardRes.ok, messageId: cardRes.messageId, archive };
  }

  /** Push a lightweight 0-Token notice when a daily digest track has no new activity. */
  private async pushEmptyTrackNotice(params: {
    track: "project" | "personal";
    dateLabel: string;
    note: string;
  }): Promise<{ ok: boolean; messageId: string | null }> {
    const identity = await this.lark.getSelfIdentity();
    if (!identity.botAvailable) return { ok: false, messageId: null };

    const config = this.configStore.load();
    const card =
      params.track === "project"
        ? buildProjectEveningBriefCard({
            dateLabel: params.dateLabel,
            projectUpdates: [],
            wikiIndexUrl: config.modules.dailyDigest.projectBrief.parentUrl || undefined,
            emptyNote: params.note,
          })
        : buildPersonalRecapCard({
            dateLabel: params.dateLabel,
            workItems: [],
            communicationItems: [],
            archiveDocUrl: config.modules.dailyDigest.personalRecap.archiveDocUrl || undefined,
            emptyNote: params.note,
          });

    const sent = await this.lark.sendCardAsBot({
      userId: identity.openId,
      card,
      idempotencyKey: `${params.track}-empty-notice-${params.dateLabel}`,
    });
    return { ok: true, messageId: sent.message_id ? String(sent.message_id) : null };
  }

  async runDailyDigestCycle(
    launcher: SessionLauncher,
    opts?: { dateLabel?: string },
  ): Promise<{ summary: string; sessionId: string | null }> {
    const config = this.configStore.load();
    const digestCfg = config.modules.dailyDigest;
    const window = getTargetDateWindow(opts?.dateLabel, digestCfg.timezone);

    // 1. Refresh watched group archive first (0 tokens)
    let syncWarning: string | null = null;
    if (digestCfg.projectBrief.enabled && config.modules.archive.enabled) {
      try {
        const sync = await this.archive.syncWatchedChats({ pruneExpired: true });
        if (!sync.ok) {
          syncWarning = `Partial sync errors (${sync.errors.length})`;
        }
      } catch (err) {
        syncWarning = err instanceof Error ? err.message : String(err);
      }
    }

    // 2. 0-Token gate for Track 1 (Project Briefs)
    const activeProjects = digestCfg.projectBrief.enabled
      ? this.getProjectDigestBundles({ includeBrief: false, includeMessages: false })
          .filter((b) => b.newMessageCount > 0)
          .map((b) => ({
            project: b.project,
            title: b.title,
            newMessageCount: b.newMessageCount,
            sinceTime: b.sinceTime,
            newestMessageTime: b.newestMessageTime,
            wikiUrl: b.wikiUrl,
          }))
      : [];

    // 3. 0-Token gate for Track 2 (Personal Daily Recap)
    let personalEvidence: PersonalDayEvidence | null = null;
    let personalEvidenceError: string | null = null;
    if (digestCfg.personalRecap.enabled) {
      try {
        personalEvidence = await this.collectPersonalRecap(window.dateLabel);
      } catch (err) {
        personalEvidenceError = err instanceof Error ? err.message : String(err);
        this.logger.warn("Personal daily recap evidence check failed", {
          error: personalEvidenceError,
        });
      }
    }

    const hasPersonalEvidence = Boolean(
      personalEvidence &&
        (personalEvidence.sentMessages.length > 0 || personalEvidence.meetings.length > 0),
    );

    // 4. Always notify enabled tracks that had no new activity (0 LLM tokens, no silent skip)
    const emptyNotices: string[] = [];
    if (
      digestCfg.projectBrief.enabled &&
      digestCfg.projectBrief.pushEveningCard &&
      activeProjects.length === 0
    ) {
      const note = syncWarning
        ? `今日暂无新增项目群实质讨论，项目活文档无需更新。\n\n⚠️ 同步提示：${syncWarning}`
        : "今日暂无新增项目群实质讨论，项目活文档无需更新。";
      try {
        const res = await this.pushEmptyTrackNotice({
          track: "project",
          dateLabel: window.dateLabel,
          note,
        });
        if (res.ok) emptyNotices.push("project-empty");
      } catch (err) {
        this.logger.warn("Failed to push empty project evening brief notice", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (
      digestCfg.personalRecap.enabled &&
      digestCfg.personalRecap.pushMarkdownMessage &&
      !hasPersonalEvidence
    ) {
      if (personalEvidenceError) {
        await this.lark.notifyOwnerError({
          scope: `个人晚报数据采集失败 (${window.dateLabel})`,
          message: personalEvidenceError,
          detail: "定时晚报已正常触发，但拉取本人当日消息/会议记录失败，未生成今日个人工作回顾。",
          dedupeKey: `daily-digest-personal-err:${window.dateLabel}`,
          cooldownMs: 0,
        });
        emptyNotices.push("personal-error-alert");
      } else {
        try {
          const res = await this.pushEmptyTrackNotice({
            track: "personal",
            dateLabel: window.dateLabel,
            note: "今日未检测到本人发送的工作消息或已结束会议，无需归档个人日报。",
          });
          if (res.ok) emptyNotices.push("personal-empty");
        } catch (err) {
          this.logger.warn("Failed to push empty personal recap notice", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (activeProjects.length === 0 && !hasPersonalEvidence) {
      const noticeSuffix = emptyNotices.length > 0 ? `; notices=${emptyNotices.join(",")}` : "";
      return {
        summary: `no new project or personal activity for ${window.dateLabel} (0 tokens${noticeSuffix})`,
        sessionId: null,
      };
    }

    const { sessionId } = await launcher.createAndPrompt({
      title: `[每日晚报] ${window.dateLabel}`,
      directory: config.runtime.sessionDirectory,
      agent: "feishu-assistant",
      taskType: "digest",
      model: config.runtime.model,
      promptBuilder: () =>
        buildDailyDigestPrompt({
          dateLabel: window.dateLabel,
          activeProjects,
          personalTrack: {
            enabled: digestCfg.personalRecap.enabled,
            hasEvidence: hasPersonalEvidence,
            sentMessageCount: personalEvidence?.sentMessages.length ?? 0,
            meetingCount: personalEvidence?.meetings.length ?? 0,
            archiveDocUrl: digestCfg.personalRecap.archiveDocUrl,
            pushMarkdownMessage: digestCfg.personalRecap.pushMarkdownMessage,
          },
          projectPushCard: digestCfg.projectBrief.pushEveningCard,
          syncWarning,
        }),
    });

    const noticeSuffix = emptyNotices.length > 0 ? `, notices=${emptyNotices.join(",")}` : "";
    return {
      summary: `dispatched digest (${activeProjects.length} projects, personal=${hasPersonalEvidence}${noticeSuffix}) -> ${sessionId}`,
      sessionId,
    };
  }
}
