import type { ChatTier, FeedTagsArchiveConfig, WatchedChatConfig } from "../../config/schema.js";
import type { ConfigStore } from "../../config/store.js";
import type { LarkCliClient } from "../../core/lark-client.js";
import { createLogger, type Logger } from "../../core/logger.js";
import type {
  ArchivedChatMessage,
  AssistantStorage,
  SearchArchiveParams,
} from "../../core/storage.js";
import { isBotSender, normalizeArchivedMessage } from "./filters.js";

export interface SyncWatchedChatsResult {
  ok: boolean;
  discoveredFromTags: number;
  syncedChats: number;
  totalInserted: number;
  totalSkipped: number;
  prunedExpired: number;
  errors: Array<{ chatId: string; chatName: string; error: string }>;
}

export interface FeedTagGroupOverview {
  groupId: string;
  tagName: string;
  resolvedProject: string;
  resolvedTier: ChatTier;
  chatCount: number;
  chats: Array<{ chatId: string; chatName: string }>;
}

const TAG_TIER_PREFIX_RE = /^(?:\[(P[012])\]|(P[012])[\s\-_:：]+)(.+)$/i;

/**
 * Parse a Feishu Feed Tag name into `{ project, tier }`.
 * Supports optional natural conventions like `P0-项目A` or `[P0] 核心项目`,
 * as well as explicit `tagRules` overrides in config.
 */
export function parseFeedTagMeta(
  tagName: string,
  feedTagsCfg: FeedTagsArchiveConfig,
): { project: string; tier: ChatTier; enabled: boolean; includeBots: boolean } {
  const trimmed = tagName.trim();
  const explicitRule = feedTagsCfg.tagRules[trimmed];

  let inferredTier: ChatTier = feedTagsCfg.defaultTier;
  let inferredProject = trimmed;

  const match = TAG_TIER_PREFIX_RE.exec(trimmed);
  if (match) {
    const rawTier = (match[1] ?? match[2] ?? "").toUpperCase();
    if (rawTier === "P0" || rawTier === "P1" || rawTier === "P2") {
      inferredTier = rawTier;
    }
    inferredProject = (match[3] ?? trimmed).trim() || trimmed;
  }

  return {
    project: explicitRule?.project?.trim() || inferredProject,
    tier: explicitRule?.tier ?? inferredTier,
    enabled: explicitRule?.enabled ?? true,
    includeBots: explicitRule?.includeBots ?? false,
  };
}

export class ArchiveService {
  private readonly storage: AssistantStorage;
  private readonly lark: LarkCliClient;
  private readonly configStore: ConfigStore;
  private readonly logger: Logger;

  constructor(
    storage: AssistantStorage,
    lark: LarkCliClient,
    configStore: ConfigStore,
    opts?: { logger?: Logger },
  ) {
    this.storage = storage;
    this.lark = lark;
    this.configStore = configStore;
    this.logger = opts?.logger ?? createLogger("archive");
  }

  /**
   * Resolve the effective watched chat list by combining:
   * 1. Dynamic Feishu Feed Groups (会话标签) when `feedTags.enabled = true`
   * 2. Optional pinned shortcuts (置顶群) when `feedTags.includeShortcuts = true`
   * 3. Manual `watchedChats` config entries (highest precedence override by `chatId`)
   */
  async resolveEffectiveWatchedChats(): Promise<{
    chats: WatchedChatConfig[];
    discoveredFromTags: number;
  }> {
    const config = this.configStore.load();
    const archiveCfg = config.modules.archive;
    const feedCfg = archiveCfg.feedTags;

    const merged = new Map<string, WatchedChatConfig>();
    let discoveredFromTags = 0;

    if (feedCfg.enabled) {
      const includeSet = new Set(feedCfg.includeTags.map((s) => s.trim()).filter(Boolean));
      const excludeSet = new Set(feedCfg.excludeTags.map((s) => s.trim()).filter(Boolean));

      try {
        const groups = await this.lark.listFeedGroups();
        for (const group of groups) {
          if (excludeSet.has(group.name)) continue;
          if (includeSet.size > 0 && !includeSet.has(group.name)) continue;

          const meta = parseFeedTagMeta(group.name, feedCfg);
          if (!meta.enabled || meta.tier === "P2") continue;

          const items = await this.lark.listFeedGroupItems(group.groupId);
          for (const item of items) {
            const existing = merged.get(item.chatId);
            // If a chat appears in multiple tags, keep the higher-priority tier (P0 > P1)
            if (existing && existing.tier === "P0" && meta.tier !== "P0") {
              continue;
            }
            if (!existing) discoveredFromTags += 1;
            merged.set(item.chatId, {
              chatId: item.chatId,
              name: item.chatName || item.chatId,
              tier: meta.tier,
              project: meta.project,
              keywords: [meta.project, group.name].filter(Boolean),
              enabled: true,
              includeBots: meta.includeBots,
              note: `auto:feed_tag:${group.name}`,
            });
          }
        }
      } catch (err) {
        this.logger.warn("Failed to auto-discover chats from Feishu feed tags; using manual watchedChats", {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      if (feedCfg.includeShortcuts) {
        try {
          const shortcuts = await this.lark.listFeedShortcuts();
          for (const sc of shortcuts) {
            const existing = merged.get(sc.chatId);
            if (!existing) {
              discoveredFromTags += 1;
              merged.set(sc.chatId, {
                chatId: sc.chatId,
                name: sc.chatName || sc.chatId,
                tier: "P0",
                project: "PINNED",
                keywords: [],
                enabled: true,
                includeBots: false,
                note: "auto:feed_shortcut",
              });
            } else {
              // Promote tagged + pinned chats to P0
              existing.tier = "P0";
            }
          }
        } catch (err) {
          this.logger.warn("Failed to read Feishu feed shortcuts", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // Manual `watchedChats` overrides take precedence by chatId (allows muting with P2 or custom bots)
    for (const manual of archiveCfg.watchedChats) {
      merged.set(manual.chatId, manual);
    }

    return {
      chats: Array.from(merged.values()),
      discoveredFromTags,
    };
  }

  async listFeedTagGroups(): Promise<FeedTagGroupOverview[]> {
    const config = this.configStore.load();
    const feedCfg = config.modules.archive.feedTags;
    const groups = await this.lark.listFeedGroups();
    const overview: FeedTagGroupOverview[] = [];

    for (const group of groups) {
      const meta = parseFeedTagMeta(group.name, feedCfg);
      const items = await this.lark.listFeedGroupItems(group.groupId);
      overview.push({
        groupId: group.groupId,
        tagName: group.name,
        resolvedProject: meta.project,
        resolvedTier: meta.tier,
        chatCount: items.length,
        chats: items.map((i) => ({ chatId: i.chatId, chatName: i.chatName })),
      });
    }
    return overview;
  }

  async syncWatchedChats(opts?: {
    tiers?: ChatTier[];
    maxPagesPerChat?: number;
    pruneExpired?: boolean;
  }): Promise<SyncWatchedChatsResult> {
    const config = this.configStore.load();
    const archiveCfg = config.modules.archive;
    const allowedTiers = new Set<ChatTier>(opts?.tiers ?? archiveCfg.syncTiers);
    const maxPages = opts?.maxPagesPerChat ?? archiveCfg.maxPagesPerChat;

    const { chats: resolvedChats, discoveredFromTags } = await this.resolveEffectiveWatchedChats();
    const targetChats = resolvedChats.filter((c) => c.enabled && allowedTiers.has(c.tier));

    const cursors = new Map(this.storage.listChatSyncCursors().map((c) => [c.chatId, c]));
    let totalInserted = 0;
    let totalSkipped = 0;
    let syncedChats = 0;
    const errors: Array<{ chatId: string; chatName: string; error: string }> = [];

    for (const chat of targetChats) {
      try {
        const cursor = cursors.get(chat.chatId);
        const startIso = cursor?.lastMessageTime
          ? cursor.lastMessageTime
          : new Date(Date.now() - archiveCfg.initialLookbackHours * 3600 * 1000).toISOString();

        const rawMsgs = await this.lark.listChatMessages({
          chatId: chat.chatId,
          startIso,
          order: "asc",
          pageSize: 50,
          pageAll: true,
          pageLimit: maxPages,
        });

        const normalized: ArchivedChatMessage[] = [];
        let maxTime = cursor?.lastMessageTime ?? null;
        let maxTimeMs = cursor?.lastMessageTimeMs ?? 0;

        for (const raw of rawMsgs) {
          if (!chat.includeBots && isBotSender(raw.sender)) {
            continue;
          }
          const item = normalizeArchivedMessage(raw, chat, archiveCfg.noiseFilterEnabled);
          if (!item) continue;
          normalized.push(item);
          if (item.createTimeMs >= maxTimeMs && item.createTime) {
            maxTimeMs = item.createTimeMs;
            maxTime = item.createTime;
          }
        }

        const { inserted, skipped } = this.storage.upsertArchiveMessages(normalized);
        totalInserted += inserted;
        totalSkipped += skipped;
        syncedChats += 1;

        this.storage.updateChatSyncCursor({
          chatId: chat.chatId,
          chatName: chat.name,
          project: chat.project,
          tier: chat.tier,
          lastMessageTime: maxTime,
          lastMessageTimeMs: maxTimeMs,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn("Failed to sync watched chat", {
          chatId: chat.chatId,
          chatName: chat.name,
          error: msg,
        });
        errors.push({ chatId: chat.chatId, chatName: chat.name, error: msg });
      }
    }

    let prunedExpired = 0;
    if (opts?.pruneExpired ?? true) {
      prunedExpired = this.storage.pruneExpiredArchiveMessages(archiveCfg.retentionDays);
    }

    return {
      ok: errors.length === 0,
      discoveredFromTags,
      syncedChats,
      totalInserted,
      totalSkipped,
      prunedExpired,
      errors,
    };
  }

  searchProjectChat(params: SearchArchiveParams): ArchivedChatMessage[] {
    return this.storage.searchArchiveMessages(params);
  }

  async discoverChats(query?: string): Promise<Array<{ chatId: string; name: string; description: string }>> {
    const raw = await this.lark.listChats({ query, pageSize: 50 });
    return raw
      .map((item) => ({
        chatId: String(item.chat_id ?? ""),
        name: String(item.name ?? ""),
        description: String(item.description ?? ""),
      }))
      .filter((c) => Boolean(c.chatId));
  }
}
