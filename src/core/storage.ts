import crypto from "node:crypto";
import { openSqliteDatabase, type SqliteDatabase, type SqlValue } from "./sqlite.js";

export function utcNowIso(): string {
  return new Date().toISOString();
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // EPERM indicates the process exists under another user; ESRCH indicates it has exited.
    return code === "EPERM";
  }
}

export type DraftStatus = "pending" | "sent" | "rejected";

export interface DraftRecord {
  draftId: string;
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  chatName: string;
  senderId: string;
  senderName: string;
  originalContent: string;
  messageAppLink: string;
  analysis: string;
  suggestedTasks: string[];
  replyText: string;
  initialReplyText: string;
  userEdited: boolean;
  rejectReason: string;
  replyInThread: boolean;
  status: DraftStatus;
  notifiedViaBot: boolean;
  botNotifyMessageId: string | null;
  sentMessageId: string | null;
  analysisSessionId: string | null;
  isExternal: boolean;
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
}

export interface CreateDraftParams {
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  chatName: string;
  senderId: string;
  senderName: string;
  originalContent: string;
  messageAppLink: string;
  analysis: string;
  suggestedTasks: string[];
  replyText: string;
  replyInThread: boolean;
  analysisSessionId?: string | null;
  isExternal?: boolean;
}

export interface ArchivedChatMessage {
  messageId: string;
  chatId: string;
  chatName: string;
  project: string;
  senderId: string;
  senderName: string;
  senderType: string;
  msgType: string;
  createTime: string;
  createTimeMs: number;
  threadId: string | null;
  replyTo?: string | null;
  content: string;
  appLink: string;
  isNoise?: boolean;
  ingestedAt?: string;
}

export interface SearchArchiveParams {
  query?: string;
  queries?: string[];
  project?: string;
  chatId?: string;
  sender?: string;
  sinceIso?: string;
  untilIso?: string;
  includeNoise?: boolean;
  limit?: number;
}

export interface ChatSyncCursor {
  chatId: string;
  chatName: string;
  project: string;
  lastMessageTime: string | null;
  lastMessageTimeMs: number;
  lastSyncedAt: string;
  totalMessages: number;
}

export type ProposalStatus = "pending" | "applied" | "rejected";

export interface StyleProposalRecord {
  proposalId: string;
  status: ProposalStatus;
  summary: string;
  changesJson: string;
  statsJson: string;
  botNotifyMessageId: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface SummaryStats {
  dbPath: string;
  driver: string;
  dbUsedMb: number;
  pollCursor: string | null;
  pendingDrafts: number;
  sentDrafts: number;
  archivedMessages: number;
  projectBriefs: number;
  pendingProposals: number;
}

export interface JobRunRecord {
  jobId: string;
  status: "running" | "ok" | "error" | "skipped";
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  summary: string;
  error: string | null;
  consecutiveErrors: number;
  runCount: number;
}

export interface ProjectBriefRow {
  project: string;
  title: string;
  payloadJson: string;
  lastDigestMessageTime: string | null;
  updatedAt: string;
}

export interface ArchiveContextWindowOptions {
  /** Number of neighboring messages before and after each anchor (default 2, max 5) */
  windowSize?: number;
  /** Maximum time distance in minutes around each anchor (default 30) */
  maxMinutes?: number;
  /** Maximum anchor messages to expand (default 5) */
  maxAnchors?: number;
  /** Include low-signal noise messages in context (default false) */
  includeNoise?: boolean;
  /** Message IDs to exclude from returned context */
  excludeMessageIds?: Iterable<string>;
}

const ARCHIVE_FTS_SCHEMA_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS chat_archive_fts USING fts5(
  message_id UNINDEXED,
  chat_name,
  project,
  sender_name,
  content,
  content='chat_archive_messages',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS trg_archive_ai AFTER INSERT ON chat_archive_messages BEGIN
  INSERT INTO chat_archive_fts(rowid, message_id, chat_name, project, sender_name, content)
  VALUES (new.rowid, new.message_id, new.chat_name, new.project, new.sender_name, new.content);
END;

CREATE TRIGGER IF NOT EXISTS trg_archive_ad AFTER DELETE ON chat_archive_messages BEGIN
  INSERT INTO chat_archive_fts(chat_archive_fts, rowid, message_id, chat_name, project, sender_name, content)
  VALUES ('delete', old.rowid, old.message_id, old.chat_name, old.project, old.sender_name, old.content);
END;

CREATE TRIGGER IF NOT EXISTS trg_archive_au AFTER UPDATE ON chat_archive_messages BEGIN
  INSERT INTO chat_archive_fts(chat_archive_fts, rowid, message_id, chat_name, project, sender_name, content)
  VALUES ('delete', old.rowid, old.message_id, old.chat_name, old.project, old.sender_name, old.content);
  INSERT INTO chat_archive_fts(rowid, message_id, chat_name, project, sender_name, content)
  VALUES (new.rowid, new.message_id, new.chat_name, new.project, new.sender_name, new.content);
END;
`;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kv_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leader_leases (
  lease_key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  pid INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS processed_messages (
  message_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  chat_type TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  create_time TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'seen'
);

CREATE TABLE IF NOT EXISTS drafts (
  draft_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  chat_type TEXT NOT NULL,
  chat_name TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  original_content TEXT NOT NULL,
  message_app_link TEXT NOT NULL,
  analysis TEXT NOT NULL,
  suggested_tasks_json TEXT NOT NULL,
  reply_text TEXT NOT NULL,
  initial_reply_text TEXT NOT NULL DEFAULT '',
  user_edited INTEGER NOT NULL DEFAULT 0,
  reject_reason TEXT NOT NULL DEFAULT '',
  reply_in_thread INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  notified_via_bot INTEGER NOT NULL DEFAULT 0,
  bot_notify_message_id TEXT,
  sent_message_id TEXT,
  analysis_session_id TEXT,
  is_external INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sent_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_drafts_status_created ON drafts(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_drafts_message_id ON drafts(message_id);
CREATE INDEX IF NOT EXISTS idx_drafts_bot_notify ON drafts(bot_notify_message_id);

CREATE TABLE IF NOT EXISTS processed_callbacks (
  event_id TEXT PRIMARY KEY,
  processed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_archive_messages (
  message_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  chat_name TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  sender_type TEXT NOT NULL DEFAULT 'user',
  msg_type TEXT NOT NULL DEFAULT 'text',
  create_time TEXT NOT NULL,
  create_time_ms INTEGER NOT NULL DEFAULT 0,
  thread_id TEXT,
  reply_to TEXT,
  content TEXT NOT NULL,
  app_link TEXT NOT NULL DEFAULT '',
  is_noise INTEGER NOT NULL DEFAULT 0,
  ingested_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_archive_chat_time ON chat_archive_messages(chat_id, create_time_ms DESC);
CREATE INDEX IF NOT EXISTS idx_archive_project_time ON chat_archive_messages(project, create_time_ms DESC);
CREATE INDEX IF NOT EXISTS idx_archive_reply_to ON chat_archive_messages(reply_to);

${ARCHIVE_FTS_SCHEMA_SQL}

CREATE TABLE IF NOT EXISTS chat_sync_cursors (
  chat_id TEXT PRIMARY KEY,
  chat_name TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  last_message_time TEXT,
  last_message_time_ms INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_briefs (
  project TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  last_digest_message_time TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS style_proposals (
  proposal_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending',
  summary TEXT NOT NULL,
  changes_json TEXT NOT NULL,
  stats_json TEXT NOT NULL DEFAULT '{}',
  bot_notify_message_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_style_proposals_status ON style_proposals(status, created_at DESC);

CREATE TABLE IF NOT EXISTS job_runs (
  job_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  summary TEXT NOT NULL DEFAULT '',
  error TEXT,
  consecutive_errors INTEGER NOT NULL DEFAULT 0,
  run_count INTEGER NOT NULL DEFAULT 0
);
`;

function rowToDraft(row: Record<string, unknown>): DraftRecord {
  let tasks: string[] = [];
  try {
    const parsed = JSON.parse(String(row.suggested_tasks_json ?? "[]"));
    if (Array.isArray(parsed)) tasks = parsed.map(String);
  } catch {
    tasks = [];
  }
  const replyText = String(row.reply_text ?? "");
  const initialReplyText = String(row.initial_reply_text ?? "") || replyText;
  return {
    draftId: String(row.draft_id),
    messageId: String(row.message_id),
    chatId: String(row.chat_id),
    chatType: row.chat_type === "group" ? "group" : "p2p",
    chatName: String(row.chat_name ?? ""),
    senderId: String(row.sender_id ?? ""),
    senderName: String(row.sender_name ?? ""),
    originalContent: String(row.original_content ?? ""),
    messageAppLink: String(row.message_app_link ?? ""),
    analysis: String(row.analysis ?? ""),
    suggestedTasks: tasks,
    replyText,
    initialReplyText,
    userEdited: Boolean(row.user_edited),
    rejectReason: String(row.reject_reason ?? ""),
    replyInThread: Boolean(row.reply_in_thread),
    status: (row.status as DraftStatus) ?? "pending",
    notifiedViaBot: Boolean(row.notified_via_bot),
    botNotifyMessageId: row.bot_notify_message_id ? String(row.bot_notify_message_id) : null,
    sentMessageId: row.sent_message_id ? String(row.sent_message_id) : null,
    analysisSessionId: row.analysis_session_id ? String(row.analysis_session_id) : null,
    isExternal: Boolean(row.is_external),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    sentAt: row.sent_at ? String(row.sent_at) : null,
  };
}

function rowToArchivedMessage(r: Record<string, unknown>): ArchivedChatMessage {
  return {
    messageId: String(r.message_id),
    chatId: String(r.chat_id),
    chatName: String(r.chat_name),
    project: String(r.project ?? ""),
    senderId: String(r.sender_id),
    senderName: String(r.sender_name),
    senderType: String(r.sender_type ?? "user"),
    msgType: String(r.msg_type ?? "text"),
    createTime: String(r.create_time),
    createTimeMs: Number(r.create_time_ms ?? 0),
    threadId: r.thread_id ? String(r.thread_id) : null,
    replyTo: r.reply_to ? String(r.reply_to) : null,
    content: String(r.content ?? ""),
    appLink: String(r.app_link ?? ""),
    isNoise: Boolean(r.is_noise),
    ingestedAt: String(r.ingested_at ?? ""),
  };
}

/**
 * Build an FTS5 trigram MATCH expression when every whitespace-separated term has
 * length >= 3 (FTS5 trigram cannot index 1–2 char terms). Returns `null` when any
 * term is shorter than 3 chars so callers route directly to `LIKE`.
 */
function escapeLikePattern(token: string): string {
  return token.replace(/[\\%_]/g, "\\$&");
}

function buildTrigramFtsQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter(Boolean);
  if (tokens.length === 0) return null;
  if (tokens.some((t) => Array.from(t).length < 3)) return null;
  return tokens.map((t) => `"${t}"`).join(" AND ");
}

export class AssistantStorage {
  readonly dbPath: string;
  readonly db: SqliteDatabase;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.db = openSqliteDatabase(dbPath);
    this.db.exec(SCHEMA_SQL);
    this.ensureArchiveFtsTrigram();
  }

  private ensureArchiveFtsTrigram(): void {
    const row = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chat_archive_fts'")
      .get<{ sql: string }>();
    if (!row?.sql || /tokenize\s*=\s*['"]?trigram/i.test(row.sql)) {
      return;
    }
    this.db.transaction(() => {
      this.db.exec(`
        DROP TRIGGER IF EXISTS trg_archive_ai;
        DROP TRIGGER IF EXISTS trg_archive_ad;
        DROP TRIGGER IF EXISTS trg_archive_au;
        DROP TABLE IF EXISTS chat_archive_fts;
      `);
      this.db.exec(ARCHIVE_FTS_SCHEMA_SQL);
      this.db.exec("INSERT INTO chat_archive_fts(chat_archive_fts) VALUES('rebuild');");
    });
  }

  close(): void {
    this.db.close();
  }

  // -------------------------------------------------------------------------
  // KV State
  // -------------------------------------------------------------------------

  getKv(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM kv_state WHERE key = ?")
      .get<{ value: string }>(key);
    return row ? row.value : null;
  }

  setKv(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO kv_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, utcNowIso());
  }

  // -------------------------------------------------------------------------
  // Leader Lease (cross-process / multi-location singleton coordination)
  // -------------------------------------------------------------------------

  acquireOrRenewLease(
    leaseKey: string,
    ownerId: string,
    ttlMs: number,
    nowMs = Date.now(),
    opts?: { isPidAlive?: (pid: number) => boolean },
  ): boolean {
    const checkAlive = opts?.isPidAlive ?? isProcessAlive;
    return this.db.transaction(() => {
      const existing = this.db
        .prepare("SELECT owner_id, pid, expires_at_ms FROM leader_leases WHERE lease_key = ?")
        .get<{ owner_id: string; pid: number; expires_at_ms: number }>(leaseKey);

      if (
        existing &&
        existing.owner_id !== ownerId &&
        existing.expires_at_ms > nowMs &&
        checkAlive(existing.pid)
      ) {
        return false;
      }

      const expiresAt = nowMs + ttlMs;
      this.db
        .prepare(
          `INSERT INTO leader_leases (lease_key, owner_id, pid, acquired_at, expires_at_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(lease_key) DO UPDATE SET
             owner_id = excluded.owner_id,
             pid = excluded.pid,
             acquired_at = excluded.acquired_at,
             expires_at_ms = excluded.expires_at_ms`,
        )
        .run(leaseKey, ownerId, process.pid, utcNowIso(), expiresAt);
      return true;
    });
  }

  releaseLease(leaseKey: string, ownerId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM leader_leases WHERE lease_key = ? AND owner_id = ?")
      .run(leaseKey, ownerId);
    return res.changes > 0;
  }

  // -------------------------------------------------------------------------
  // Processed Messages & Callback Deduplication
  // -------------------------------------------------------------------------

  isMessageProcessed(messageId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS found FROM processed_messages WHERE message_id = ?")
      .get(messageId);
    return row !== undefined;
  }

  getProcessedMessageCreateTime(messageId: string): string | null {
    const row = this.db
      .prepare("SELECT create_time FROM processed_messages WHERE message_id = ?")
      .get<{ create_time: string }>(messageId);
    return row?.create_time ? String(row.create_time) : null;
  }

  markMessageProcessed(params: {
    messageId: string;
    chatId: string;
    chatType: string;
    senderId: string;
    senderName: string;
    createTime: string;
    status?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO processed_messages
         (message_id, chat_id, chat_type, sender_id, sender_name, create_time, seen_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET status = excluded.status`,
      )
      .run(
        params.messageId,
        params.chatId,
        params.chatType,
        params.senderId,
        params.senderName,
        params.createTime,
        utcNowIso(),
        params.status ?? "seen",
      );
  }

  claimCallbackEvent(eventId: string): boolean {
    const res = this.db
      .prepare(
        "INSERT OR IGNORE INTO processed_callbacks (event_id, processed_at) VALUES (?, ?)",
      )
      .run(eventId, utcNowIso());
    return res.changes > 0;
  }

  // -------------------------------------------------------------------------
  // Draft State Machine (pending -> sent | rejected)
  // -------------------------------------------------------------------------

  createDraft(params: CreateDraftParams): DraftRecord {
    const draftId = `drf_${crypto.randomBytes(6).toString("hex")}`;
    const now = utcNowIso();
    this.db
      .prepare(
        `INSERT INTO drafts (
           draft_id, message_id, chat_id, chat_type, chat_name, sender_id, sender_name,
           original_content, message_app_link, analysis, suggested_tasks_json,
           reply_text, initial_reply_text, user_edited, reject_reason,
           reply_in_thread, status, notified_via_bot, bot_notify_message_id,
           sent_message_id, analysis_session_id, is_external, created_at, updated_at, sent_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, 'pending', 0, NULL, NULL, ?, ?, ?, ?, NULL)`,
      )
      .run(
        draftId,
        params.messageId,
        params.chatId,
        params.chatType,
        params.chatName,
        params.senderId,
        params.senderName,
        params.originalContent,
        params.messageAppLink,
        params.analysis,
        JSON.stringify(params.suggestedTasks),
        params.replyText,
        params.replyText,
        params.replyInThread ? 1 : 0,
        params.analysisSessionId ?? null,
        params.isExternal ? 1 : 0,
        now,
        now,
      );
    const created = this.getDraft(draftId);
    if (!created) throw new Error(`Failed to reload newly created draft ${draftId}`);
    return created;
  }

  getDraft(draftId: string): DraftRecord | null {
    const row = this.db
      .prepare("SELECT * FROM drafts WHERE draft_id = ?")
      .get<Record<string, unknown>>(draftId);
    return row ? rowToDraft(row) : null;
  }

  getDraftByNotifyMessageId(botNotifyMessageId: string): DraftRecord | null {
    const row = this.db
      .prepare("SELECT * FROM drafts WHERE bot_notify_message_id = ?")
      .get<Record<string, unknown>>(botNotifyMessageId);
    return row ? rowToDraft(row) : null;
  }

  attachDraftNotifyMessage(draftId: string, botNotifyMessageId: string | null): DraftRecord {
    this.db
      .prepare(
        `UPDATE drafts
         SET notified_via_bot = 1, bot_notify_message_id = ?, updated_at = ?
         WHERE draft_id = ?`,
      )
      .run(botNotifyMessageId, utcNowIso(), draftId);
    const updated = this.getDraft(draftId);
    if (!updated) throw new Error(`Draft not found: ${draftId}`);
    return updated;
  }

  markDraftSent(
    draftId: string,
    opts: { sentMessageId?: string | null; finalReplyText?: string },
  ): DraftRecord {
    return this.db.transaction(() => {
      const existing = this.getDraft(draftId);
      if (!existing) throw new Error(`Draft not found: ${draftId}`);
      if (existing.status !== "pending") {
        throw new Error(`Draft ${draftId} is already ${existing.status}`);
      }
      const finalReply = opts.finalReplyText ?? existing.replyText;
      const userEdited = finalReply.trim() !== existing.initialReplyText.trim();
      const now = utcNowIso();
      this.db
        .prepare(
          `UPDATE drafts
           SET status = 'sent', reply_text = ?, user_edited = ?,
               sent_message_id = ?, updated_at = ?, sent_at = ?
           WHERE draft_id = ? AND status = 'pending'`,
        )
        .run(finalReply, userEdited ? 1 : 0, opts.sentMessageId ?? null, now, now, draftId);
      const updated = this.getDraft(draftId);
      if (!updated) throw new Error(`Draft disappeared: ${draftId}`);
      return updated;
    });
  }

  markDraftRejected(draftId: string, rejectReason = ""): DraftRecord {
    return this.db.transaction(() => {
      const existing = this.getDraft(draftId);
      if (!existing) throw new Error(`Draft not found: ${draftId}`);
      if (existing.status !== "pending") {
        throw new Error(`Draft ${draftId} is already ${existing.status}`);
      }
      this.db
        .prepare(
          `UPDATE drafts
           SET status = 'rejected', reject_reason = ?, updated_at = ?
           WHERE draft_id = ? AND status = 'pending'`,
        )
        .run(rejectReason, utcNowIso(), draftId);
      const updated = this.getDraft(draftId);
      if (!updated) throw new Error(`Draft disappeared: ${draftId}`);
      return updated;
    });
  }

  listDrafts(opts?: {
    status?: DraftStatus | "all";
    limit?: number;
    offset?: number;
  }): { drafts: DraftRecord[]; total: number } {
    const status = opts?.status ?? "all";
    const limit = opts?.limit ?? 20;
    const offset = opts?.offset ?? 0;

    if (status === "all") {
      const totalRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM drafts")
        .get<{ cnt: number }>();
      const rows = this.db
        .prepare("SELECT * FROM drafts ORDER BY created_at DESC LIMIT ? OFFSET ?")
        .all<Record<string, unknown>>(limit, offset);
      return { drafts: rows.map(rowToDraft), total: Number(totalRow?.cnt ?? 0) };
    }

    const totalRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM drafts WHERE status = ?")
      .get<{ cnt: number }>(status);
    const rows = this.db
      .prepare("SELECT * FROM drafts WHERE status = ? ORDER BY created_at DESC LIMIT ? OFFSET ?")
      .all<Record<string, unknown>>(status, limit, offset);
    return { drafts: rows.map(rowToDraft), total: Number(totalRow?.cnt ?? 0) };
  }

  // -------------------------------------------------------------------------
  // Watched Chat Archive & FTS5 Search
  // -------------------------------------------------------------------------

  upsertArchiveMessages(messages: ArchivedChatMessage[]): { inserted: number; skipped: number } {
    if (messages.length === 0) return { inserted: 0, skipped: 0 };
    return this.db.transaction(() => {
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO chat_archive_messages (
           message_id, chat_id, chat_name, project,
           sender_id, sender_name, sender_type, msg_type,
           create_time, create_time_ms, thread_id, reply_to, content, app_link, is_noise, ingested_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let inserted = 0;
      const now = utcNowIso();
      for (const m of messages) {
        const res = stmt.run(
          m.messageId,
          m.chatId,
          m.chatName,
          m.project,
          m.senderId,
          m.senderName,
          m.senderType,
          m.msgType,
          m.createTime,
          m.createTimeMs,
          m.threadId,
          m.replyTo ?? null,
          m.content,
          m.appLink,
          m.isNoise ? 1 : 0,
          m.ingestedAt ?? now,
        );
        if (res.changes > 0) inserted += 1;
      }
      return { inserted, skipped: messages.length - inserted };
    });
  }

  updateChatSyncCursor(params: {
    chatId: string;
    chatName: string;
    project: string;
    lastMessageTime: string | null;
    lastMessageTimeMs: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO chat_sync_cursors
         (chat_id, chat_name, project, last_message_time, last_message_time_ms, last_synced_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           chat_name = excluded.chat_name,
           project = excluded.project,
           last_message_time = CASE
             WHEN excluded.last_message_time_ms >= chat_sync_cursors.last_message_time_ms
               THEN excluded.last_message_time
             ELSE chat_sync_cursors.last_message_time
           END,
           last_message_time_ms = MAX(chat_sync_cursors.last_message_time_ms, excluded.last_message_time_ms),
           last_synced_at = excluded.last_synced_at`,
      )
      .run(
        params.chatId,
        params.chatName,
        params.project,
        params.lastMessageTime,
        params.lastMessageTimeMs,
        utcNowIso(),
      );
  }

  listChatSyncCursors(): ChatSyncCursor[] {
    const rows = this.db
      .prepare(
        `SELECT c.*, COALESCE(m.cnt, 0) AS total_messages
         FROM chat_sync_cursors c
         LEFT JOIN (
           SELECT chat_id, COUNT(*) AS cnt FROM chat_archive_messages GROUP BY chat_id
         ) m ON c.chat_id = m.chat_id
         ORDER BY c.project ASC, c.chat_name ASC`,
      )
      .all<Record<string, unknown>>();
    return rows.map((r) => ({
      chatId: String(r.chat_id),
      chatName: String(r.chat_name),
      project: String(r.project ?? ""),
      lastMessageTime: r.last_message_time ? String(r.last_message_time) : null,
      lastMessageTimeMs: Number(r.last_message_time_ms ?? 0),
      lastSyncedAt: String(r.last_synced_at),
      totalMessages: Number(r.total_messages ?? 0),
    }));
  }

  searchArchiveMessages(params: SearchArchiveParams): ArchivedChatMessage[] {
    const limit = Math.min(Math.max(params.limit ?? 30, 1), 200);
    const clauses: string[] = [];
    const bind: SqlValue[] = [];

    if (!params.includeNoise) {
      clauses.push("m.is_noise = 0");
    }
    if (params.project) {
      clauses.push("UPPER(m.project) = UPPER(?)");
      bind.push(params.project);
    }
    if (params.chatId) {
      clauses.push("m.chat_id = ?");
      bind.push(params.chatId);
    }
    if (params.sender?.trim()) {
      clauses.push("m.sender_name LIKE ? ESCAPE '\\'");
      bind.push(`%${escapeLikePattern(params.sender.trim())}%`);
    }
    if (params.sinceIso) {
      const ms = Date.parse(params.sinceIso);
      if (!Number.isNaN(ms)) {
        clauses.push("m.create_time_ms > ?");
        bind.push(ms);
      }
    }
    if (params.untilIso) {
      const ms = Date.parse(params.untilIso);
      if (!Number.isNaN(ms)) {
        clauses.push("m.create_time_ms <= ?");
        bind.push(ms);
      }
    }

    const runSingleQuery = (queryText: string, perQueryLimit: number): ArchivedChatMessage[] => {
      const ftsQuery = buildTrigramFtsQuery(queryText);
      if (ftsQuery) {
        const whereSql = clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "";
        try {
          const ftsRows = this.db
            .prepare(
              `SELECT m.*
               FROM chat_archive_fts f
               JOIN chat_archive_messages m ON m.rowid = f.rowid
               WHERE chat_archive_fts MATCH ? ${whereSql}
               ORDER BY bm25(chat_archive_fts) ASC, m.create_time_ms DESC
               LIMIT ?`,
            )
            .all<Record<string, unknown>>(ftsQuery, ...bind, perQueryLimit);
          return ftsRows.map(rowToArchivedMessage);
        } catch {
          // Fall back to LIKE if FTS5 rejects special syntax
        }
      }

      // Direct LIKE path for 1–2 char tokens (e.g. short CJK terms like "诊断" or "PR") or FTS syntax fallback
      const tokens = queryText
        .split(/\s+/)
        .map((t) => t.trim())
        .filter(Boolean);
      const likeClauses = [...clauses];
      const likeBind: SqlValue[] = [...bind];
      for (const token of tokens) {
        likeClauses.push(
          "(m.content LIKE ? ESCAPE '\\' OR m.sender_name LIKE ? ESCAPE '\\' OR m.chat_name LIKE ? ESCAPE '\\')",
        );
        const pattern = `%${escapeLikePattern(token)}%`;
        likeBind.push(pattern, pattern, pattern);
      }
      const likeRows = this.db
        .prepare(
          `SELECT m.*
           FROM chat_archive_messages m
           WHERE ${likeClauses.join(" AND ")}
           ORDER BY m.create_time_ms DESC
           LIMIT ?`,
        )
        .all<Record<string, unknown>>(...likeBind, perQueryLimit);
      return likeRows.map(rowToArchivedMessage);
    };

    const queryList = Array.from(
      new Set(
        [params.query ?? "", ...(params.queries ?? [])]
          .map((q) => q.trim())
          .filter(Boolean),
      ),
    ).slice(0, 5);

    if (queryList.length === 1) {
      return runSingleQuery(queryList[0]!, limit);
    }

    if (queryList.length > 1) {
      // Interleave per-alias results by rank so one high-frequency alias cannot crowd out others
      const lists = queryList.map((q) => runSingleQuery(q, limit));
      const seen = new Set<string>();
      const merged: ArchivedChatMessage[] = [];
      let rank = 0;
      while (merged.length < limit) {
        let progressed = false;
        for (const list of lists) {
          if (rank >= list.length) continue;
          progressed = true;
          const item = list[rank]!;
          if (!seen.has(item.messageId)) {
            seen.add(item.messageId);
            merged.push(item);
            if (merged.length >= limit) break;
          }
        }
        if (!progressed) break;
        rank += 1;
      }
      return merged;
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT m.*
         FROM chat_archive_messages m
         ${whereSql}
         ORDER BY m.create_time_ms DESC
         LIMIT ?`,
      )
      .all<Record<string, unknown>>(...bind, limit);
    return rows.map(rowToArchivedMessage);
  }

  getArchiveMessagesByIds(messageIds: string[]): ArchivedChatMessage[] {
    const unique = Array.from(new Set(messageIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM chat_archive_messages
         WHERE message_id IN (${placeholders})
         ORDER BY create_time_ms ASC`,
      )
      .all<Record<string, unknown>>(...unique);
    return rows.map(rowToArchivedMessage);
  }

  /**
   * Fetch neighboring messages before and after the top anchor hits in the same chat
   * within `±maxMinutes`, using `idx_archive_chat_time(chat_id, create_time_ms DESC)`.
   */
  getArchiveContextWindow(
    anchors: ArchivedChatMessage[],
    opts?: ArchiveContextWindowOptions,
  ): ArchivedChatMessage[] {
    const windowSize = Math.min(Math.max(Math.trunc(opts?.windowSize ?? 2), 0), 5);
    if (windowSize === 0 || anchors.length === 0) return [];

    const maxMinutes = Math.max(1, opts?.maxMinutes ?? 30);
    const maxAnchors = Math.min(Math.max(Math.trunc(opts?.maxAnchors ?? 5), 1), 20);
    const windowMs = maxMinutes * 60 * 1000;
    const noiseClause = opts?.includeNoise ? "" : "AND is_noise = 0";

    const excluded = new Set<string>();
    for (const id of opts?.excludeMessageIds ?? []) {
      const clean = id.trim();
      if (clean) excluded.add(clean);
    }
    for (const a of anchors) {
      if (a.messageId) excluded.add(a.messageId);
    }

    const beforeStmt = this.db.prepare(
      `SELECT * FROM chat_archive_messages
       WHERE chat_id = ? AND create_time_ms <= ? AND create_time_ms >= ? AND message_id != ? ${noiseClause}
       ORDER BY create_time_ms DESC, message_id DESC
       LIMIT ?`,
    );
    const afterStmt = this.db.prepare(
      `SELECT * FROM chat_archive_messages
       WHERE chat_id = ? AND create_time_ms >= ? AND create_time_ms <= ? AND message_id != ? ${noiseClause}
       ORDER BY create_time_ms ASC, message_id ASC
       LIMIT ?`,
    );

    const collected = new Map<string, ArchivedChatMessage>();
    let expanded = 0;
    for (const anchor of anchors) {
      if (expanded >= maxAnchors) break;
      if (!anchor.chatId || anchor.createTimeMs <= 0) continue;
      expanded += 1;

      const minMs = Math.max(1, anchor.createTimeMs - windowMs);
      const maxMs = anchor.createTimeMs + windowMs;

      const beforeRows = beforeStmt.all<Record<string, unknown>>(
        anchor.chatId,
        anchor.createTimeMs,
        minMs,
        anchor.messageId,
        windowSize,
      );
      const afterRows = afterStmt.all<Record<string, unknown>>(
        anchor.chatId,
        anchor.createTimeMs,
        maxMs,
        anchor.messageId,
        windowSize,
      );

      for (const row of [...beforeRows, ...afterRows]) {
        const msg = rowToArchivedMessage(row);
        if (excluded.has(msg.messageId) || collected.has(msg.messageId)) continue;
        collected.set(msg.messageId, msg);
      }
    }

    return Array.from(collected.values()).sort((a, b) => {
      if (a.chatId !== b.chatId) return a.chatId.localeCompare(b.chatId);
      if (a.createTimeMs !== b.createTimeMs) return a.createTimeMs - b.createTimeMs;
      return a.messageId.localeCompare(b.messageId);
    });
  }

  getUsedDatabaseBytes(): number {
    const pageSize = Number(
      (this.db.prepare("PRAGMA page_size").get() as Record<string, unknown> | undefined)?.page_size ?? 4096,
    );
    const pageCount = Number(
      (this.db.prepare("PRAGMA page_count").get() as Record<string, unknown> | undefined)?.page_count ?? 0,
    );
    const freelistCount = Number(
      (this.db.prepare("PRAGMA freelist_count").get() as Record<string, unknown> | undefined)?.freelist_count ?? 0,
    );
    return Math.max(0, pageCount - freelistCount) * pageSize;
  }

  /**
   * Prune archived messages older than `retentionDays`.
   * When `maxDbBytes` is provided, pruning is gated by active SQLite page usage
   * (`(page_count - freelist_count) * page_size`) and deletes oldest expired
   * messages in batches until usage drops to or below `maxDbBytes` (never touching
   * messages inside the `retentionDays` protection window).
   */
  pruneExpiredArchiveMessages(
    retentionDays: number,
    opts?: { maxDbBytes?: number; nowMs?: number; batchSize?: number },
  ): number {
    const nowMs = opts?.nowMs ?? Date.now();
    const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
    const maxDbBytes = opts?.maxDbBytes;

    if (maxDbBytes !== undefined && maxDbBytes > 0) {
      if (this.getUsedDatabaseBytes() <= maxDbBytes) {
        return 0;
      }
      const batchSize = Math.max(1, opts?.batchSize ?? 500);
      const deleteBatchStmt = this.db.prepare(
        `DELETE FROM chat_archive_messages
         WHERE message_id IN (
           SELECT message_id
           FROM chat_archive_messages
           WHERE create_time_ms > 0 AND create_time_ms < ?
           ORDER BY create_time_ms ASC
           LIMIT ?
         )`,
      );
      const optimizeStmt = this.db.prepare(
        "INSERT INTO chat_archive_fts(chat_archive_fts) VALUES('optimize')",
      );
      let totalDeleted = 0;
      while (this.getUsedDatabaseBytes() > maxDbBytes) {
        const res = deleteBatchStmt.run(cutoffMs, batchSize);
        if (res.changes === 0) break;
        totalDeleted += res.changes;
        optimizeStmt.run();
      }
      return totalDeleted;
    }

    const res = this.db
      .prepare("DELETE FROM chat_archive_messages WHERE create_time_ms > 0 AND create_time_ms < ?")
      .run(cutoffMs);
    if (res.changes > 0) {
      this.db.exec("INSERT INTO chat_archive_fts(chat_archive_fts) VALUES('optimize');");
    }
    return res.changes;
  }

  // -------------------------------------------------------------------------
  // Project Briefs
  // -------------------------------------------------------------------------

  upsertProjectBrief(row: Omit<ProjectBriefRow, "updatedAt">): ProjectBriefRow {
    const now = utcNowIso();
    this.db
      .prepare(
        `INSERT INTO project_briefs
         (project, title, payload_json, last_digest_message_time, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project) DO UPDATE SET
           title = excluded.title,
           payload_json = excluded.payload_json,
           last_digest_message_time = COALESCE(excluded.last_digest_message_time, project_briefs.last_digest_message_time),
           updated_at = excluded.updated_at`,
      )
      .run(
        row.project,
        row.title,
        row.payloadJson,
        row.lastDigestMessageTime,
        now,
      );
    return { ...row, updatedAt: now };
  }

  getProjectBrief(project: string): ProjectBriefRow | null {
    const r = this.db
      .prepare(
        "SELECT project, title, payload_json, last_digest_message_time, updated_at FROM project_briefs WHERE UPPER(project) = UPPER(?)",
      )
      .get<Record<string, unknown>>(project);
    if (!r) return null;
    return {
      project: String(r.project),
      title: String(r.title),
      payloadJson: String(r.payload_json),
      lastDigestMessageTime: r.last_digest_message_time ? String(r.last_digest_message_time) : null,
      updatedAt: String(r.updated_at),
    };
  }

  listProjectBriefs(): ProjectBriefRow[] {
    const rows = this.db
      .prepare(
        "SELECT project, title, payload_json, last_digest_message_time, updated_at FROM project_briefs ORDER BY project ASC",
      )
      .all<Record<string, unknown>>();
    return rows.map((r) => ({
      project: String(r.project),
      title: String(r.title),
      payloadJson: String(r.payload_json),
      lastDigestMessageTime: r.last_digest_message_time ? String(r.last_digest_message_time) : null,
      updatedAt: String(r.updated_at),
    }));
  }

  // -------------------------------------------------------------------------
  // Style Proposals (pending -> applied | rejected)
  // -------------------------------------------------------------------------

  createStyleProposal(params: {
    summary: string;
    changesJson: string;
    statsJson?: string;
  }): StyleProposalRecord {
    const proposalId = `stp_${crypto.randomBytes(6).toString("hex")}`;
    const now = utcNowIso();
    this.db
      .prepare(
        `INSERT INTO style_proposals
         (proposal_id, status, summary, changes_json, stats_json, bot_notify_message_id, created_at, updated_at, resolved_at)
         VALUES (?, 'pending', ?, ?, ?, NULL, ?, ?, NULL)`,
      )
      .run(proposalId, params.summary, params.changesJson, params.statsJson ?? "{}", now, now);
    const created = this.getStyleProposal(proposalId);
    if (!created) throw new Error(`Failed to reload style proposal ${proposalId}`);
    return created;
  }

  getStyleProposal(proposalId: string): StyleProposalRecord | null {
    const r = this.db
      .prepare("SELECT * FROM style_proposals WHERE proposal_id = ?")
      .get<Record<string, unknown>>(proposalId);
    if (!r) return null;
    return {
      proposalId: String(r.proposal_id),
      status: (r.status as ProposalStatus) ?? "pending",
      summary: String(r.summary),
      changesJson: String(r.changes_json),
      statsJson: String(r.stats_json ?? "{}"),
      botNotifyMessageId: r.bot_notify_message_id ? String(r.bot_notify_message_id) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
    };
  }

  attachStyleProposalNotifyMessage(proposalId: string, messageId: string | null): void {
    this.db
      .prepare("UPDATE style_proposals SET bot_notify_message_id = ?, updated_at = ? WHERE proposal_id = ?")
      .run(messageId, utcNowIso(), proposalId);
  }

  resolveStyleProposal(
    proposalId: string,
    status: "applied" | "rejected",
    appliedChangeIds?: string[],
  ): StyleProposalRecord {
    return this.db.transaction(() => {
      const existing = this.getStyleProposal(proposalId);
      if (!existing) throw new Error(`Style proposal not found: ${proposalId}`);
      if (existing.status !== "pending") {
        throw new Error(`Style proposal ${proposalId} is already ${existing.status}`);
      }
      const now = utcNowIso();
      let nextStatsJson = existing.statsJson;
      if (appliedChangeIds !== undefined) {
        let statsObj: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(existing.statsJson);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            statsObj = parsed as Record<string, unknown>;
          }
        } catch {
          statsObj = {};
        }
        statsObj.appliedChangeIds = appliedChangeIds;
        nextStatsJson = JSON.stringify(statsObj);
      }
      this.db
        .prepare(
          `UPDATE style_proposals
           SET status = ?, stats_json = ?, updated_at = ?, resolved_at = ?
           WHERE proposal_id = ? AND status = 'pending'`,
        )
        .run(status, nextStatsJson, now, now, proposalId);
      const updated = this.getStyleProposal(proposalId);
      if (!updated) throw new Error(`Style proposal disappeared: ${proposalId}`);
      return updated;
    });
  }

  // -------------------------------------------------------------------------
  // Scheduler Job Runs
  // -------------------------------------------------------------------------

  recordJobRun(record: JobRunRecord): void {
    this.db
      .prepare(
        `INSERT INTO job_runs
         (job_id, status, started_at, finished_at, duration_ms, summary, error, consecutive_errors, run_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           status = excluded.status,
           started_at = excluded.started_at,
           finished_at = excluded.finished_at,
           duration_ms = excluded.duration_ms,
           summary = excluded.summary,
           error = excluded.error,
           consecutive_errors = excluded.consecutive_errors,
           run_count = excluded.run_count`,
      )
      .run(
        record.jobId,
        record.status,
        record.startedAt,
        record.finishedAt,
        record.durationMs,
        record.summary,
        record.error,
        record.consecutiveErrors,
        record.runCount,
      );
  }

  listJobRuns(): JobRunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM job_runs ORDER BY job_id ASC")
      .all<Record<string, unknown>>();
    return rows.map((r) => ({
      jobId: String(r.job_id),
      status: r.status as JobRunRecord["status"],
      startedAt: String(r.started_at),
      finishedAt: r.finished_at ? String(r.finished_at) : null,
      durationMs: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
      summary: String(r.summary ?? ""),
      error: r.error ? String(r.error) : null,
      consecutiveErrors: Number(r.consecutive_errors ?? 0),
      runCount: Number(r.run_count ?? 0),
    }));
  }

  getSummaryStats(): SummaryStats {
    const pendingDrafts = Number(
      this.db.prepare("SELECT COUNT(*) AS cnt FROM drafts WHERE status = 'pending'").get<{ cnt: number }>()?.cnt ?? 0,
    );
    const sentDrafts = Number(
      this.db.prepare("SELECT COUNT(*) AS cnt FROM drafts WHERE status = 'sent'").get<{ cnt: number }>()?.cnt ?? 0,
    );
    const archivedMessages = Number(
      this.db.prepare("SELECT COUNT(*) AS cnt FROM chat_archive_messages").get<{ cnt: number }>()?.cnt ?? 0,
    );
    const projectBriefs = Number(
      this.db.prepare("SELECT COUNT(*) AS cnt FROM project_briefs").get<{ cnt: number }>()?.cnt ?? 0,
    );
    const pendingProposals = Number(
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM style_proposals WHERE status = 'pending'")
        .get<{ cnt: number }>()?.cnt ?? 0,
    );
    const dbUsedMb = Number((this.getUsedDatabaseBytes() / (1024 * 1024)).toFixed(2));
    return {
      dbPath: this.dbPath,
      driver: this.db.driver,
      dbUsedMb,
      pollCursor: this.getKv("poll_cursor_iso"),
      pendingDrafts,
      sentDrafts,
      archivedMessages,
      projectBriefs,
      pendingProposals,
    };
  }
}
