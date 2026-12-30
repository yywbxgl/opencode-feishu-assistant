import type { ArchiveModuleConfig } from "../../config/schema.js";
import type { ConfigStore } from "../../config/store.js";
import type { LarkCliClient } from "../../core/lark-client.js";
import { createLogger, type Logger } from "../../core/logger.js";
import type {
  ArchiveContextWindowOptions,
  ArchivedChatMessage,
  AssistantStorage,
  SearchArchiveParams,
} from "../../core/storage.js";
import { isBotSender, normalizeArchivedMessage, parseTimestampMs } from "./filters.js";

const DEFAULT_MAX_PAGES_PER_CHAT = 3;
const DEFAULT_INITIAL_LOOKBACK_HOURS = 72;
const NOISE_FILTER_ENABLED = true;

export interface ResolvedWatchedChat {
  chatId: string;
  name: string;
  project: string;
  includeBots: boolean;
  source: "feed_tag" | "feed_shortcut";
  tagName?: string;
}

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
  enabled: boolean;
  excluded: boolean;
  chatCount: number;
  chats: Array<{ chatId: string; chatName: string }>;
}

/**
 * Resolve Feishu Feed Tag metadata `{ project, enabled, includeBots }`
 * using optional explicit `tagRules` overrides in config.
 */
export function parseFeedTagMeta(
  tagName: string,
  archiveCfg: Pick<ArchiveModuleConfig, "tagRules">,
): { project: string; enabled: boolean; includeBots: boolean } {
  const trimmed = tagName.trim();
  const explicitRule = archiveCfg.tagRules[trimmed];

  return {
    project: explicitRule?.project?.trim() || trimmed,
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
   * Resolve watched chats from Feishu automatically:
   * 1. Dynamic Feishu Feed Groups (会话标签)
   * 2. Optional pinned shortcuts (置顶群) when `archive.includeShortcuts = true`
   * Any `chatId` listed in `archive.excludeChatIds` is skipped.
   */
  async resolveEffectiveWatchedChats(): Promise<{
    chats: ResolvedWatchedChat[];
    discoveredFromTags: number;
  }> {
    const config = this.configStore.load();
    const archiveCfg = config.modules.archive;

    const merged = new Map<string, ResolvedWatchedChat>();
    const excludeChatSet = new Set(archiveCfg.excludeChatIds.map((s) => s.trim()).filter(Boolean));
    const includeSet = new Set(archiveCfg.includeTags.map((s) => s.trim()).filter(Boolean));
    const excludeTagSet = new Set(archiveCfg.excludeTags.map((s) => s.trim()).filter(Boolean));
    let discoveredFromTags = 0;

    const groups = await this.lark.listFeedGroups();
    for (const group of groups) {
      if (excludeTagSet.has(group.name)) continue;
      if (includeSet.size > 0 && !includeSet.has(group.name)) continue;

      const meta = parseFeedTagMeta(group.name, archiveCfg);
      if (!meta.enabled) continue;

      let items: Array<{ chatId: string; chatName: string; feedType: string; updateTimeMs: number }>;
      try {
        items = await this.lark.listFeedGroupItems(group.groupId);
      } catch (err) {
        this.logger.warn("Failed to list chats for Feishu feed tag", {
          groupId: group.groupId,
          tagName: group.name,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      for (const item of items) {
        if (excludeChatSet.has(item.chatId)) continue;
        if (merged.has(item.chatId)) continue;

        discoveredFromTags += 1;
        merged.set(item.chatId, {
          chatId: item.chatId,
          name: item.chatName || item.chatId,
          project: meta.project,
          includeBots: meta.includeBots,
          source: "feed_tag",
          tagName: group.name,
        });
      }
    }

    if (archiveCfg.includeShortcuts) {
      try {
        const shortcuts = await this.lark.listFeedShortcuts();
        for (const sc of shortcuts) {
          if (excludeChatSet.has(sc.chatId)) continue;
          if (merged.has(sc.chatId)) continue;

          discoveredFromTags += 1;
          merged.set(sc.chatId, {
            chatId: sc.chatId,
            name: sc.chatName || sc.chatId,
            project: "PINNED",
            includeBots: false,
            source: "feed_shortcut",
          });
        }
      } catch (err) {
        this.logger.warn("Failed to read Feishu feed shortcuts", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      chats: Array.from(merged.values()),
      discoveredFromTags,
    };
  }

  async listFeedTagGroups(): Promise<FeedTagGroupOverview[]> {
    const config = this.configStore.load();
    const archiveCfg = config.modules.archive;
    const includeSet = new Set(archiveCfg.includeTags.map((s) => s.trim()).filter(Boolean));
    const excludeTagSet = new Set(archiveCfg.excludeTags.map((s) => s.trim()).filter(Boolean));
    const groups = await this.lark.listFeedGroups();
    const overview: FeedTagGroupOverview[] = [];

    for (const group of groups) {
      const meta = parseFeedTagMeta(group.name, archiveCfg);
      const excluded =
        excludeTagSet.has(group.name) || (includeSet.size > 0 && !includeSet.has(group.name));
      const items = await this.lark.listFeedGroupItems(group.groupId);
      overview.push({
        groupId: group.groupId,
        tagName: group.name,
        resolvedProject: meta.project,
        enabled: meta.enabled,
        excluded,
        chatCount: items.length,
        chats: items.map((i) => ({ chatId: i.chatId, chatName: i.chatName })),
      });
    }
    return overview;
  }

  async syncWatchedChats(opts?: {
    maxPagesPerChat?: number;
    pruneExpired?: boolean;
  }): Promise<SyncWatchedChatsResult> {
    const config = this.configStore.load();
    const archiveCfg = config.modules.archive;
    const maxPages = opts?.maxPagesPerChat ?? DEFAULT_MAX_PAGES_PER_CHAT;

    const { chats: targetChats, discoveredFromTags } = await this.resolveEffectiveWatchedChats();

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
          : new Date(Date.now() - DEFAULT_INITIAL_LOOKBACK_HOURS * 3600 * 1000).toISOString();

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
          // Always advance sync cursor across all fetched messages (including skipped bot messages)
          // so consecutive bot floods cannot freeze the chat cursor permanently.
          const rawTimeStr = String(raw.create_time ?? "").trim();
          const rawTimeMs = parseTimestampMs(raw.create_time);
          if (rawTimeMs >= maxTimeMs && rawTimeMs > 0) {
            maxTimeMs = rawTimeMs;
            maxTime =
              rawTimeStr && !/^\d+$/.test(rawTimeStr)
                ? rawTimeStr
                : new Date(rawTimeMs).toISOString();
          }

          if (!chat.includeBots && isBotSender(raw.sender)) {
            continue;
          }
          const item = normalizeArchivedMessage(raw, chat, NOISE_FILTER_ENABLED);
          if (!item) continue;
          normalized.push(item);
        }

        const { inserted, skipped } = this.storage.upsertArchiveMessages(normalized);
        totalInserted += inserted;
        totalSkipped += skipped;
        syncedChats += 1;

        this.storage.updateChatSyncCursor({
          chatId: chat.chatId,
          chatName: chat.name,
          project: chat.project,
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
      prunedExpired = this.storage.pruneExpiredArchiveMessages(archiveCfg.retentionDays, {
        maxDbBytes: archiveCfg.maxDbSizeMb * 1024 * 1024,
      });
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

  getArchiveMessagesByIds(messageIds: string[]): ArchivedChatMessage[] {
    return this.storage.getArchiveMessagesByIds(messageIds);
  }

  getArchiveContextWindow(
    anchors: ArchivedChatMessage[],
    opts?: ArchiveContextWindowOptions,
  ): ArchivedChatMessage[] {
    return this.storage.getArchiveContextWindow(anchors, opts);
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
