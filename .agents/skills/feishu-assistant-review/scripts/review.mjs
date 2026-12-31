#!/usr/bin/env node
/**
 * Strictly read-only retrospective collector for opencode-feishu-assistant.
 * Uses Node 22+ built-in `node:sqlite` with `{ readOnly: true }` and zero external dependencies.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function parseArgs(argv) {
  const opts = {
    days: null,
    limit: 20,
    home:
      process.env.FEISHU_ASSISTANT_HOME ||
      path.join(os.homedir(), ".config", "opencode-feishu-assistant"),
    opencodeDb: path.join(
      process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"),
      "opencode",
      "opencode.db",
    ),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--days" && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n > 0) opts.days = n;
    } else if (arg === "--limit" && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n > 0) opts.limit = Math.min(n, 100);
    } else if (arg === "--home" && argv[i + 1]) {
      opts.home = path.resolve(argv[++i]);
    } else if (arg === "--opencode-db" && argv[i + 1]) {
      opts.opencodeDb = path.resolve(argv[++i]);
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node review.mjs [--days <N>] [--limit <N>] [--home <dir>] [--opencode-db <path>]",
      );
      process.exit(0);
    }
  }
  return opts;
}

function safeParseJson(raw, fallback = null) {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function collectMarkdownStats(homeDir) {
  const result = {
    style: null,
    projects: [],
    daily: [],
  };

  const stylePath = path.join(homeDir, "STYLE.md");
  if (fs.existsSync(stylePath)) {
    const text = fs.readFileSync(stylePath, "utf8");
    const lines = text.split(/\r?\n/);
    let inRules = false;
    let replyRuleCount = 0;
    for (const line of lines) {
      if (/^##\s+/.test(line)) {
        inRules = /回复与过滤规则|reply rules|rules/i.test(line);
        continue;
      }
      if (inRules && /^[-*]\s+/.test(line.trim()) && !line.includes("暂无自定义规则")) {
        replyRuleCount += 1;
      }
    }
    result.style = {
      chars: text.length,
      lines: lines.length,
      replyRuleCount,
    };
  }

  const projectsDir = path.join(homeDir, "projects");
  if (fs.existsSync(projectsDir)) {
    for (const file of fs.readdirSync(projectsDir).filter((f) => f.endsWith(".md")).sort()) {
      const text = fs.readFileSync(path.join(projectsDir, file), "utf8");
      result.projects.push({
        file,
        chars: text.length,
        lines: text.split(/\r?\n/).length,
      });
    }
  }

  const dailyDir = path.join(homeDir, "daily");
  if (fs.existsSync(dailyDir)) {
    for (const file of fs
      .readdirSync(dailyDir)
      .filter((f) => f.endsWith(".md"))
      .sort((a, b) => b.localeCompare(a))) {
      const text = fs.readFileSync(path.join(dailyDir, file), "utf8");
      const dates = [...text.matchAll(/^##\s+(\d{4}-\d{2}-\d{2})\s*$/gm)].map((m) => m[1]);
      result.daily.push({
        file,
        chars: text.length,
        lines: text.split(/\r?\n/).length,
        dayCount: dates.length,
        newestDate: dates[0] ?? null,
        oldestDate: dates.at(-1) ?? null,
      });
    }
  }

  return result;
}

function collectAssistantDbStats(dbPath, opts) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const sinceIso = opts.days
      ? new Date(Date.now() - opts.days * 24 * 3600 * 1000).toISOString()
      : null;
    const draftDateClause = sinceIso ? "WHERE created_at >= ?" : "";
    const draftDateParams = sinceIso ? [sinceIso] : [];

    const archiveOverview = db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(is_noise), 0) AS noise,
                MIN(create_time) AS minTime,
                MAX(create_time) AS maxTime
         FROM chat_archive_messages`,
      )
      .get();

    const archiveByProject = db
      .prepare(
        `SELECT project,
                COUNT(*) AS total,
                SUM(CASE WHEN is_noise = 0 THEN 1 ELSE 0 END) AS clean,
                SUM(CASE WHEN is_noise = 1 THEN 1 ELSE 0 END) AS noise
         FROM chat_archive_messages
         GROUP BY project
         ORDER BY total DESC`,
      )
      .all();

    const projectBriefs = db
      .prepare(
        `SELECT project, title, payload_json, last_digest_message_time, updated_at
         FROM project_briefs
         ORDER BY updated_at DESC`,
      )
      .all()
      .map((row) => {
        const payload = safeParseJson(String(row.payload_json ?? "{}"), {});
        return {
          project: row.project,
          payloadBytes: String(row.payload_json ?? "").length,
          openRisksCount: Array.isArray(payload?.openRisksBlockers)
            ? payload.openRisksBlockers.length
            : 0,
          recentUpdatesCount: Array.isArray(payload?.recentUpdates)
            ? payload.recentUpdates.length
            : 0,
          decisionsCount: Array.isArray(payload?.decisions)
            ? payload.decisions.length
            : 0,
          linksCount: Array.isArray(payload?.links)
            ? payload.links.length
            : 0,
          lastDigestMessageTime: row.last_digest_message_time,
          updatedAt: row.updated_at,
        };
      });

    const processedStatus = db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM processed_messages
         GROUP BY status
         ORDER BY count DESC`,
      )
      .all();

    const draftsByTier = db
      .prepare(
        `SELECT CASE
                  WHEN analysis_session_id = 'l1-stateless' THEN 'L1'
                  WHEN analysis_session_id IS NULL OR analysis_session_id = '' THEN 'unknown'
                  ELSE 'L2'
                END AS tier,
                status,
                COUNT(*) AS count,
                COALESCE(SUM(user_edited), 0) AS edited
         FROM drafts
         ${draftDateClause}
         GROUP BY tier, status
         ORDER BY tier, status`,
      )
      .all(...draftDateParams);

    const rejectReasons = db
      .prepare(
        `SELECT reject_reason AS rejectReason, COUNT(*) AS count
         FROM drafts
         WHERE status = 'rejected' ${sinceIso ? "AND created_at >= ?" : ""}
         GROUP BY reject_reason
         ORDER BY count DESC`,
      )
      .all(...draftDateParams);

    const editedSent = db
      .prepare(
        `SELECT draft_id AS draftId,
                chat_type AS chatType,
                chat_name AS chatName,
                sender_name AS senderName,
                analysis_session_id AS analysisSessionId,
                original_content AS originalContent,
                initial_reply_text AS initialReplyText,
                reply_text AS replyText,
                created_at AS createdAt
         FROM drafts
         WHERE status = 'sent' AND user_edited = 1 ${sinceIso ? "AND created_at >= ?" : ""}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(...draftDateParams, opts.limit);

    const uneditedSent = db
      .prepare(
        `SELECT draft_id AS draftId,
                chat_type AS chatType,
                chat_name AS chatName,
                sender_name AS senderName,
                analysis_session_id AS analysisSessionId,
                original_content AS originalContent,
                reply_text AS replyText,
                created_at AS createdAt
         FROM drafts
         WHERE status = 'sent' AND user_edited = 0 ${sinceIso ? "AND created_at >= ?" : ""}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(...draftDateParams, Math.min(opts.limit, 10));

    const manualRejected = db
      .prepare(
        `SELECT draft_id AS draftId,
                chat_type AS chatType,
                chat_name AS chatName,
                sender_name AS senderName,
                analysis_session_id AS analysisSessionId,
                reject_reason AS rejectReason,
                original_content AS originalContent,
                initial_reply_text AS initialReplyText,
                created_at AS createdAt
         FROM drafts
         WHERE status = 'rejected' AND reject_reason != 'manual_replied' ${sinceIso ? "AND created_at >= ?" : ""}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(...draftDateParams, opts.limit);

    const styleProposals = db
      .prepare(
        `SELECT proposal_id AS proposalId,
                status,
                summary,
                changes_json AS changesJson,
                created_at AS createdAt,
                resolved_at AS resolvedAt
         FROM style_proposals
         ORDER BY created_at DESC
         LIMIT 6`,
      )
      .all()
      .map((row) => ({
        proposalId: row.proposalId,
        status: row.status,
        summary: row.summary,
        changes: safeParseJson(String(row.changesJson ?? "[]"), []),
        createdAt: row.createdAt,
        resolvedAt: row.resolvedAt,
      }));

    const l2SessionIds = db
      .prepare(
        `SELECT DISTINCT analysis_session_id AS sid
         FROM drafts
         WHERE analysis_session_id IS NOT NULL
           AND analysis_session_id NOT IN ('', 'l1-stateless')
           ${sinceIso ? "AND created_at >= ?" : ""}`,
      )
      .all(...draftDateParams)
      .map((r) => String(r.sid));

    return {
      sinceIso,
      archive: { overview: archiveOverview, byProject: archiveByProject },
      projectBriefs,
      processedMessages: processedStatus,
      drafts: {
        byTier: draftsByTier,
        rejectReasons,
        editedSent,
        uneditedSent,
        manualRejected,
      },
      styleProposals,
      l2SessionIds,
    };
  } finally {
    db.close();
  }
}

function collectOpenCodeTelemetry(opencodeDbPath, knownL2SessionIds, opts) {
  if (!fs.existsSync(opencodeDbPath)) {
    return { available: false, reason: `opencode.db not found at ${opencodeDbPath}` };
  }

  let ocDb;
  try {
    ocDb = new DatabaseSync(opencodeDbPath, { readOnly: true });
  } catch (err) {
    return {
      available: false,
      reason: `Failed to open opencode.db: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  try {
    const tables = new Set(
      ocDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name)),
    );
    if (!tables.has("session_v2") || !tables.has("session_part")) {
      return {
        available: false,
        reason: "OpenCode DB does not contain expected session_v2/session_part tables",
      };
    }

    const sinceMs = opts.days ? Date.now() - opts.days * 24 * 3600 * 1000 : 0;
    const agentSessions = ocDb
      .prepare(
        `SELECT id, time_created
         FROM session_v2
         WHERE (agent = 'feishu-assistant' OR title LIKE '%[飞书分诊]%')
           AND time_created >= ?
         ORDER BY time_created DESC`,
      )
      .all(sinceMs);

    const l2Map = new Map();
    for (const s of agentSessions) l2Map.set(String(s.id), Number(s.time_created));
    const lookupSessionStmt = ocDb.prepare(
      "SELECT id, time_created FROM session_v2 WHERE id = ? AND time_created >= ?",
    );
    for (const sid of knownL2SessionIds) {
      if (!l2Map.has(sid)) {
        const row = lookupSessionStmt.get(sid, sinceMs);
        if (row) l2Map.set(String(row.id), Number(row.time_created));
      }
    }

    const agg = {
      sessions: 0,
      usedGetContext: 0,
      usedSearchProjectChat: 0,
      usedReadDailyRecap: 0,
      usedGetMessageContext: 0,
      usedDownloadResource: 0,
      usedLarkCliShell: 0,
      usedCodebaseTools: 0,
      usedExternalSkills: 0,
      usedOpencodeMemTool: 0,
      searchExecs: 0,
      searchHitExecs: 0,
      searchZeroExecs: 0,
      searchQueryInvocations: 0,
      readDailyRecapCalls: 0,
      externalSkills: {},
    };
    const zeroHitSearches = [];
    const larkCliShellCalls = [];

    const partsStmt = ocDb.prepare(
      "SELECT data FROM session_part WHERE session_id = ? AND type = 'tool'",
    );

    for (const [sid, createdMs] of l2Map.entries()) {
      const parts = partsStmt.all(sid);
      if (parts.length === 0) continue;
      agg.sessions += 1;
      const seen = new Set();
      const dateStr = new Date(createdMs).toISOString().slice(0, 10);

      for (const p of parts) {
        const d = safeParseJson(String(p.data ?? ""), null);
        if (!d) continue;
        const name = String(d.name ?? "");
        const input = d.state?.input ?? {};
        const content =
          typeof d.state?.content === "string"
            ? d.state.content
            : JSON.stringify(d.state?.content ?? "");

        if (name === "execute") {
          const code = String(input.code ?? "");
          if (/feishu(?:\.get_context|\[["']get_context["']\])/.test(code)) {
            seen.add("usedGetContext");
          }
          if (/feishu(?:\.get_message_context|\[["']get_message_context["']\])/.test(code)) {
            seen.add("usedGetMessageContext");
          }
          if (
            /feishu(?:\.download_message_resource|\[["']download_message_resource["']\])/.test(
              code,
            )
          ) {
            seen.add("usedDownloadResource");
          }
          const dailyMatches = code.match(
            /feishu(?:\.read_daily_recap|\[["']read_daily_recap["']\])/g,
          );
          if (dailyMatches) {
            seen.add("usedReadDailyRecap");
            agg.readDailyRecapCalls += dailyMatches.length;
          }
          if (/tools\.memory\b/.test(code)) {
            seen.add("usedOpencodeMemTool");
          }
          const searchMatches = code.match(
            /feishu(?:\.search_project_chat|\[["']search_project_chat["']\])/g,
          );
          if (searchMatches) {
            seen.add("usedSearchProjectChat");
            agg.searchExecs += 1;
            agg.searchQueryInvocations += searchMatches.length;
            const hasMsgId = /om_[a-zA-Z0-9]+/.test(content);
            const totals = [...content.matchAll(/\\?"total\\?"\s*:\s*(\d+)/g)].map((m) =>
              Number(m[1]),
            );
            if (hasMsgId || totals.some((t) => t > 0)) {
              agg.searchHitExecs += 1;
            } else {
              agg.searchZeroExecs += 1;
              zeroHitSearches.push({
                sessionPrefix: sid.slice(0, 12),
                date: dateStr,
                codeExcerpt: code.slice(0, 260),
              });
            }
          }
        } else if (name === "shell") {
          const cmd = String(input.command ?? "");
          if (/\blark-cli\b/.test(cmd)) {
            seen.add("usedLarkCliShell");
            larkCliShellCalls.push({
              sessionPrefix: sid.slice(0, 12),
              date: dateStr,
              commandPrefix: cmd.replace(/\s+/g, " ").slice(0, 100),
            });
          } else {
            seen.add("usedCodebaseTools");
          }
        } else if (name === "skill") {
          const id = String(input.id ?? "");
          if (id && !id.startsWith("lark-")) {
            seen.add("usedExternalSkills");
            agg.externalSkills[id] = (agg.externalSkills[id] ?? 0) + 1;
          }
        } else if (["read", "grep", "glob"].includes(name)) {
          seen.add("usedCodebaseTools");
        }
      }

      for (const flag of seen) {
        agg[flag] += 1;
      }
    }

    const nonL2Usage = {};
    const nonL2Sessions = new Set();
    const otherRows = ocDb
      .prepare(
        `SELECT p.session_id AS sid, p.data AS data
         FROM session_part p
         JOIN session_v2 s ON s.id = p.session_id
         WHERE p.type = 'tool'
           AND p.data LIKE '%feishu%'
           AND s.time_created >= ?`,
      )
      .all(sinceMs);

    for (const row of otherRows) {
      const sid = String(row.sid);
      if (l2Map.has(sid)) continue;
      const d = safeParseJson(String(row.data ?? ""), null);
      if (!d || d.name !== "execute") continue;
      const code = String(d.state?.input?.code ?? "");
      for (const m of code.matchAll(/feishu(?:\.([a-z0-9_]+)|\[["']([a-z0-9_]+)["']\])/g)) {
        const fn = m[1] || m[2];
        if (!fn) continue;
        nonL2Usage[fn] = (nonL2Usage[fn] ?? 0) + 1;
        nonL2Sessions.add(sid);
      }
    }

    return {
      available: true,
      l2Summary: agg,
      zeroHitSearches: zeroHitSearches.slice(0, 20),
      larkCliShellCalls: larkCliShellCalls.slice(0, 20),
      interactiveFeishuToolUsage: {
        distinctSessions: nonL2Sessions.size,
        toolCalls: nonL2Usage,
      },
    };
  } finally {
    ocDb.close();
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dbPath = path.join(opts.home, "assistant.db");

  if (!fs.existsSync(dbPath)) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          error: `assistant.db not found at ${dbPath}`,
          hint: "Pass --home <dir> or set FEISHU_ASSISTANT_HOME.",
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }

  const assistantStats = collectAssistantDbStats(dbPath, opts);
  const markdownFiles = collectMarkdownStats(opts.home);
  const opencodeTelemetry = collectOpenCodeTelemetry(
    opts.opencodeDb,
    assistantStats.l2SessionIds,
    opts,
  );

  const { l2SessionIds: _omit, ...assistantPayload } = assistantStats;
  console.log(
    JSON.stringify(
      {
        ok: true,
        generatedAt: new Date().toISOString(),
        windowDays: opts.days ?? "all",
        assistantHome: opts.home,
        markdownFiles,
        ...assistantPayload,
        opencodeTelemetry,
      },
      null,
      2,
    ),
  );
}

main();
