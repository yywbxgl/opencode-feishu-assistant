import { afterEach, describe, expect, it } from "vitest";
import { AssistantStorage, isProcessAlive } from "../src/core/storage.js";

describe("AssistantStorage (SQLite + FTS5 + State Machines)", () => {
  const stores: AssistantStorage[] = [];

  function makeStorage(): AssistantStorage {
    const s = new AssistantStorage(":memory:");
    stores.push(s);
    return s;
  }

  afterEach(() => {
    for (const s of stores.splice(0)) {
      s.close();
    }
  });

  it("enforces draft state machine and tracks user edits", () => {
    const storage = makeStorage();
    const draft = storage.createDraft({
      messageId: "om_1001",
      chatId: "oc_2001",
      chatType: "group",
      chatName: "Test Group",
      senderId: "ou_sender",
      senderName: "Alice",
      originalContent: "Can you review this Gerrit PR?",
      messageAppLink: "https://applink.feishu.cn/client/message/open?openId=1",
      analysis: "Needs code review",
      suggestedTasks: ["Inspect Gerrit patchset"],
      replyText: "我先看下这个 PR，看完回复你。",
      replyInThread: false,
      analysisSessionId: "ses_abc",
    });

    expect(draft.status).toBe("pending");
    expect(draft.userEdited).toBe(false);

    storage.attachDraftNotifyMessage(draft.draftId, "om_notify_1");
    expect(storage.getDraftByNotifyMessageId("om_notify_1")?.draftId).toBe(draft.draftId);

    const sent = storage.markDraftSent(draft.draftId, {
      sentMessageId: "om_sent_1",
      finalReplyText: "已看，有两处小问题我评论在 Gerrit 里了。",
    });
    expect(sent.status).toBe("sent");
    expect(sent.userEdited).toBe(true);
    expect(sent.initialReplyText).toBe("我先看下这个 PR，看完回复你。");
    expect(sent.sentMessageId).toBe("om_sent_1");

    // Cannot send or reject an already-sent draft
    expect(() => storage.markDraftSent(draft.draftId, {})).toThrow(/already sent/);
    expect(() => storage.markDraftRejected(draft.draftId)).toThrow(/already sent/);
  });

  it("deduplicates callbacks and manages leader leases", () => {
    const storage = makeStorage();
    expect(storage.claimCallbackEvent("evt_1")).toBe(true);
    expect(storage.claimCallbackEvent("evt_1")).toBe(false);

    const now = 1_700_000_000_000;
    expect(storage.acquireOrRenewLease("leader", "owner_a", 10_000, now)).toBe(true);
    expect(storage.acquireOrRenewLease("leader", "owner_b", 10_000, now + 5_000)).toBe(false);
    // Owner A can renew
    expect(storage.acquireOrRenewLease("leader", "owner_a", 10_000, now + 5_000)).toBe(true);
    // After expiry, Owner B can take over
    expect(storage.acquireOrRenewLease("leader", "owner_b", 10_000, now + 20_000)).toBe(true);
    expect(storage.releaseLease("leader", "owner_a")).toBe(false);
    expect(storage.releaseLease("leader", "owner_b")).toBe(true);
  });

  it("immediately takes over an unexpired leader lease when the previous owner PID is dead", () => {
    const storage = makeStorage();
    const now = 1_700_000_000_000;

    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);

    expect(storage.acquireOrRenewLease("leader", "old_owner", 30_000, now)).toBe(true);
    // Simulate stale lease left behind by a dead process
    storage.db.prepare("UPDATE leader_leases SET pid = ? WHERE lease_key = ?").run(999_999, "leader");

    // Blocked while PID is reported alive
    expect(
      storage.acquireOrRenewLease("leader", "new_owner", 30_000, now + 5_000, {
        isPidAlive: () => true,
      }),
    ).toBe(false);

    // Immediately taken over when PID is no longer alive
    expect(
      storage.acquireOrRenewLease("leader", "new_owner", 30_000, now + 5_000, {
        isPidAlive: () => false,
      }),
    ).toBe(true);
  });

  it("archives group messages, supports FTS5 + CJK search, and prunes expired rows", () => {
    const storage = makeStorage();
    const tOld = Date.parse("2026-01-01T00:00:00Z");
    const tNew = Date.parse("2026-12-20T08:00:00Z");

    const res = storage.upsertArchiveMessages([
      {
        messageId: "om_old",
        chatId: "oc_proj",
        chatName: "Core Dev",
        project: "ALPHA",
        senderId: "ou_1",
        senderName: "Bob",
        senderType: "user",
        msgType: "text",
        createTime: "2026-01-01T00:00:00Z",
        createTimeMs: tOld,
        threadId: null,
        content: "Legacy baseline freeze",
        appLink: "",
      },
      {
        messageId: "om_new",
        chatId: "oc_proj",
        chatName: "Core Dev",
        project: "ALPHA",
        senderId: "ou_2",
        senderName: "Carol",
        senderType: "user",
        msgType: "text",
        createTime: "2026-12-20T08:00:00Z",
        createTimeMs: tNew,
        threadId: null,
        content: "DoIP 诊断协议超时问题已在 v2.3 修复",
        appLink: "",
      },
    ]);
    expect(res).toEqual({ inserted: 2, skipped: 0 });

    // Duplicate insert skipped
    expect(
      storage.upsertArchiveMessages([
        {
          messageId: "om_new",
          chatId: "oc_proj",
          chatName: "Core Dev",
          project: "ALPHA",
          senderId: "ou_2",
          senderName: "Carol",
          senderType: "user",
          msgType: "text",
          createTime: "2026-12-20T08:00:00Z",
          createTimeMs: tNew,
          threadId: null,
          content: "DoIP 诊断协议超时问题已在 v2.3 修复",
          appLink: "",
        },
      ]),
    ).toEqual({ inserted: 0, skipped: 1 });

    const ftsHits = storage.searchArchiveMessages({ query: "DoIP", project: "ALPHA" });
    expect(ftsHits).toHaveLength(1);
    expect(ftsHits[0]?.messageId).toBe("om_new");

    const cjkHits = storage.searchArchiveMessages({ query: "诊断协议", project: "ALPHA" });
    expect(cjkHits).toHaveLength(1);
    expect(cjkHits[0]?.messageId).toBe("om_new");

    // Multi-keyword CJK search matches even when terms are non-contiguous
    const multiCjkHits = storage.searchArchiveMessages({ query: "诊断 修复", project: "ALPHA" });
    expect(multiCjkHits).toHaveLength(1);
    expect(multiCjkHits[0]?.messageId).toBe("om_new");

    const nowMs = Date.parse("2026-12-26T00:00:00Z");
    const usedBytes = storage.getUsedDatabaseBytes();
    expect(usedBytes).toBeGreaterThan(0);

    // Dual-condition gate: even though om_old is > 180 days old, DB is under maxDbBytes so nothing is pruned
    expect(
      storage.pruneExpiredArchiveMessages(180, {
        maxDbBytes: usedBytes + 1024 * 1024,
        nowMs,
      }),
    ).toBe(0);
    expect(storage.searchArchiveMessages({ project: "ALPHA" })).toHaveLength(2);

    // When DB exceeds maxDbBytes, only expired messages older than retentionDays are pruned; recent ones remain protected
    const pruned = storage.pruneExpiredArchiveMessages(180, {
      maxDbBytes: 1,
      nowMs,
    });
    expect(pruned).toBe(1);
    const remaining = storage.searchArchiveMessages({ project: "ALPHA" });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.messageId).toBe("om_new");
  });

  it("stops batch pruning once active DB usage drops below maxDbBytes", () => {
    const storage = makeStorage();
    const emptyBytes = storage.getUsedDatabaseBytes();
    const nowMs = Date.parse("2026-12-26T00:00:00Z");
    const baseOldMs = Date.parse("2025-01-01T00:00:00Z");
    const payload = "x".repeat(1200);

    // Insert 80 expired messages spread across consecutive days so they occupy multiple SQLite pages
    const batch = Array.from({ length: 80 }, (_, idx) => {
      const ts = baseOldMs + idx * 24 * 3600 * 1000;
      return {
        messageId: `om_batch_${String(idx).padStart(3, "0")}`,
        chatId: "oc_proj",
        chatName: "Core Dev",
        project: "ALPHA",
        senderId: "ou_1",
        senderName: "Bob",
        senderType: "user",
        msgType: "text",
        createTime: new Date(ts).toISOString(),
        createTimeMs: ts,
        threadId: null,
        content: `Historical log #${idx} ${payload}`,
        appLink: "",
      };
    });
    storage.upsertArchiveMessages(batch);

    const beforeBytes = storage.getUsedDatabaseBytes();
    const targetBytes = Math.floor(emptyBytes + (beforeBytes - emptyBytes) * 0.5);
    const deleted = storage.pruneExpiredArchiveMessages(180, {
      maxDbBytes: targetBytes,
      nowMs,
      batchSize: 10,
    });

    expect(deleted).toBeGreaterThan(0);
    expect(deleted).toBeLessThan(80);
    expect(storage.getUsedDatabaseBytes()).toBeLessThanOrEqual(targetBytes);

    // Verify oldest messages were deleted first while newer expired ones were retained
    const kept = storage.searchArchiveMessages({ project: "ALPHA", limit: 100 });
    expect(kept.some((m) => m.messageId === "om_batch_000")).toBe(false);
    expect(kept.some((m) => m.messageId === "om_batch_079")).toBe(true);
  });

  it("supports FTS5 trigram substring & BM25 ranking, routes <=2 char CJK to LIKE, and upgrades legacy unicode61 FTS tables", () => {
    const storage = makeStorage();
    const baseMs = Date.parse("2026-12-20T08:00:00Z");

    storage.upsertArchiveMessages([
      {
        messageId: "om_1",
        chatId: "oc_proj",
        chatName: "Core Dev",
        project: "ALPHA",
        senderId: "ou_1",
        senderName: "Alice",
        senderType: "user",
        msgType: "text",
        createTime: new Date(baseMs).toISOString(),
        createTimeMs: baseMs,
        threadId: null,
        content: "排查诊断协议超时，已抓DoIP日志",
        appLink: "",
      },
      {
        messageId: "om_2",
        chatId: "oc_proj",
        chatName: "Core Dev",
        project: "ALPHA",
        senderId: "ou_2",
        senderName: "Bob",
        senderType: "user",
        msgType: "text",
        createTime: new Date(baseMs + 60_000).toISOString(),
        createTimeMs: baseMs + 60_000,
        threadId: null,
        content: "诊断协议 诊断协议 已经彻底修复诊断协议缓冲区泄漏",
        appLink: "",
      },
      {
        messageId: "om_3",
        chatId: "oc_proj",
        chatName: "Core Dev",
        project: "ALPHA",
        senderId: "ou_3",
        senderName: "Carol",
        senderType: "user",
        msgType: "text",
        createTime: new Date(baseMs + 120_000).toISOString(),
        createTimeMs: baseMs + 120_000,
        threadId: null,
        content: "排查 诊断协议 偶尔超时",
        appLink: "",
      },
    ]);

    // Verify FTS table uses trigram tokenizer
    const schemaRow = storage.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chat_archive_fts'")
      .get<{ sql: string }>();
    expect(schemaRow?.sql).toMatch(/tokenize\s*=\s*['"]?trigram/i);

    // >=3-char CJK substring matches ALL 3 messages (both contiguous Chinese and spaced) without truncating LIKE
    const trigramHits = storage.searchArchiveMessages({ query: "诊断协议", project: "ALPHA" });
    expect(trigramHits).toHaveLength(3);
    // BM25 ranks om_2 (higher term frequency) ahead of om_3/om_1
    expect(trigramHits[0]?.messageId).toBe("om_2");

    // Case-insensitive >=3-char ASCII substring inside contiguous Chinese text
    const asciiHits = storage.searchArchiveMessages({ query: "doip", project: "ALPHA" });
    expect(asciiHits.map((m) => m.messageId)).toEqual(["om_1"]);

    // 2-char CJK short term routes directly to LIKE (trigram alone would return 0)
    const shortCjkHits = storage.searchArchiveMessages({ query: "超时", project: "ALPHA" });
    expect(shortCjkHits.map((m) => m.messageId)).toEqual(["om_3", "om_1"]);

    // Mixed length query (4-char + 2-char) routes to LIKE and matches both terms
    const mixedHits = storage.searchArchiveMessages({ query: "诊断协议 日志", project: "ALPHA" });
    expect(mixedHits.map((m) => m.messageId)).toEqual(["om_1"]);

    // Simulate legacy unicode61 FTS5 table on disk and verify automatic upgrade + rebuild on reopen
    storage.db.exec(`
      DROP TRIGGER IF EXISTS trg_archive_ai;
      DROP TRIGGER IF EXISTS trg_archive_ad;
      DROP TRIGGER IF EXISTS trg_archive_au;
      DROP TABLE IF EXISTS chat_archive_fts;
      CREATE VIRTUAL TABLE chat_archive_fts USING fts5(
        message_id UNINDEXED,
        chat_name,
        project,
        sender_name,
        content,
        content='chat_archive_messages',
        content_rowid='rowid'
      );
    `);
    // Call internal migration via a fresh instance on a temp file or direct check
    const legacyRow = storage.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chat_archive_fts'")
      .get<{ sql: string }>();
    expect(legacyRow?.sql).not.toMatch(/trigram/i);

    (storage as unknown as { ensureArchiveFtsTrigram(): void }).ensureArchiveFtsTrigram();
    const upgradedRow = storage.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chat_archive_fts'")
      .get<{ sql: string }>();
    expect(upgradedRow?.sql).toMatch(/tokenize\s*=\s*['"]?trigram/i);
    expect(storage.searchArchiveMessages({ query: "缓冲区泄漏", project: "ALPHA" }).map((m) => m.messageId)).toEqual([
      "om_2",
    ]);
  });

  it("expands neighboring same-chat context window within ±maxMinutes while respecting noise & exclusions", () => {
    const storage = makeStorage();
    const t0 = Date.parse("2026-12-20T10:00:00Z");

    storage.upsertArchiveMessages([
      {
        messageId: "om_too_old",
        chatId: "oc_a",
        chatName: "Group A",
        project: "ALPHA",
        senderId: "u1",
        senderName: "Alice",
        senderType: "user",
        msgType: "text",
        createTime: new Date(t0 - 45 * 60_000).toISOString(),
        createTimeMs: t0 - 45 * 60_000,
        threadId: null,
        content: "45 分钟前的无关闲聊",
        appLink: "",
      },
      {
        messageId: "om_before_1",
        chatId: "oc_a",
        chatName: "Group A",
        project: "ALPHA",
        senderId: "u1",
        senderName: "Alice",
        senderType: "user",
        msgType: "text",
        createTime: new Date(t0 - 3 * 60_000).toISOString(),
        createTimeMs: t0 - 3 * 60_000,
        threadId: null,
        content: "刚才复现了网关断连",
        appLink: "",
      },
      {
        messageId: "om_anchor",
        chatId: "oc_a",
        chatName: "Group A",
        project: "ALPHA",
        senderId: "u2",
        senderName: "Bob",
        senderType: "user",
        msgType: "text",
        createTime: new Date(t0).toISOString(),
        createTimeMs: t0,
        threadId: null,
        content: "错误码 ERR_GW_504 谁见过？",
        appLink: "",
      },
      {
        messageId: "om_noise_after",
        chatId: "oc_a",
        chatName: "Group A",
        project: "ALPHA",
        senderId: "u3",
        senderName: "Carol",
        senderType: "user",
        msgType: "text",
        createTime: new Date(t0 + 1 * 60_000).toISOString(),
        createTimeMs: t0 + 1 * 60_000,
        threadId: null,
        content: "收到",
        appLink: "",
        isNoise: true,
      },
      {
        messageId: "om_after_1",
        chatId: "oc_a",
        chatName: "Group A",
        project: "ALPHA",
        senderId: "u3",
        senderName: "Carol",
        senderType: "user",
        msgType: "text",
        createTime: new Date(t0 + 2 * 60_000).toISOString(),
        createTimeMs: t0 + 2 * 60_000,
        threadId: null,
        content: "是缓冲区没释放，已在 PR-88 修复",
        appLink: "",
      },
      {
        messageId: "om_other_chat",
        chatId: "oc_b",
        chatName: "Group B",
        project: "ALPHA",
        senderId: "u4",
        senderName: "Dave",
        senderType: "user",
        msgType: "text",
        createTime: new Date(t0 + 1 * 60_000).toISOString(),
        createTimeMs: t0 + 1 * 60_000,
        threadId: null,
        content: "另一个群的消息不应混入",
        appLink: "",
      },
    ]);

    const hits = storage.searchArchiveMessages({ query: "ERR_GW_504", project: "ALPHA" });
    expect(hits.map((m) => m.messageId)).toEqual(["om_anchor"]);

    const ctx = storage.getArchiveContextWindow(hits, { windowSize: 2, maxMinutes: 30 });
    expect(ctx.map((m) => m.messageId)).toEqual(["om_before_1", "om_after_1"]);

    // Respects excludeMessageIds and windowSize=0
    expect(
      storage
        .getArchiveContextWindow(hits, {
          windowSize: 2,
          maxMinutes: 30,
          excludeMessageIds: ["om_before_1"],
        })
        .map((m) => m.messageId),
    ).toEqual(["om_after_1"]);
    expect(storage.getArchiveContextWindow(hits, { windowSize: 0 })).toEqual([]);
  });

  it("supports sender/untilIso filtering and interleaved multi-alias queries", () => {
    const storage = makeStorage();
    const baseMs = Date.parse("2026-12-21T08:00:00Z");

    storage.upsertArchiveMessages([
      {
        messageId: "om_ota_1",
        chatId: "oc_a",
        chatName: "Core",
        project: "ALPHA",
        senderId: "u1",
        senderName: "Alice",
        senderType: "user",
        msgType: "text",
        createTime: new Date(baseMs).toISOString(),
        createTimeMs: baseMs,
        threadId: null,
        content: "OTA 固件包已上传测试环境",
        appLink: "",
      },
      {
        messageId: "om_ota_2",
        chatId: "oc_a",
        chatName: "Core",
        project: "ALPHA",
        senderId: "u2",
        senderName: "Bob",
        senderType: "user",
        msgType: "text",
        createTime: new Date(baseMs + 60_000).toISOString(),
        createTimeMs: baseMs + 60_000,
        threadId: null,
        content: "OTA 回滚验证完成",
        appLink: "",
      },
      {
        messageId: "om_upgrade_1",
        chatId: "oc_a",
        chatName: "Core",
        project: "ALPHA",
        senderId: "u1",
        senderName: "Alice",
        senderType: "user",
        msgType: "text",
        createTime: new Date(baseMs + 120_000).toISOString(),
        createTimeMs: baseMs + 120_000,
        threadId: null,
        content: "升级流程说明见附件",
        appLink: "",
      },
      {
        messageId: "om_both",
        chatId: "oc_a",
        chatName: "Core",
        project: "ALPHA",
        senderId: "u2",
        senderName: "Bob",
        senderType: "user",
        msgType: "text",
        createTime: new Date(baseMs + 180_000).toISOString(),
        createTimeMs: baseMs + 180_000,
        threadId: null,
        content: "OTA 升级总表已更新",
        appLink: "",
      },
    ]);

    // Multi-alias queries interleave by rank and deduplicate overlapping hits
    const interleaved = storage.searchArchiveMessages({
      queries: ["OTA", "升级"],
      project: "ALPHA",
      limit: 2,
    });
    expect(interleaved).toHaveLength(2);
    expect(new Set(interleaved.map((m) => m.messageId)).size).toBe(2);
    expect(interleaved.some((m) => m.content.includes("OTA"))).toBe(true);
    expect(interleaved.some((m) => m.content.includes("升级"))).toBe(true);

    const allAliases = storage.searchArchiveMessages({
      queries: ["OTA", "升级"],
      project: "ALPHA",
      limit: 10,
    });
    expect(allAliases).toHaveLength(4);

    // Sender & untilIso filters narrow cleanly
    const bySenderAndTime = storage.searchArchiveMessages({
      project: "ALPHA",
      sender: "Alice",
      untilIso: new Date(baseMs + 60_000).toISOString(),
    });
    expect(bySenderAndTime.map((m) => m.messageId)).toEqual(["om_ota_1"]);
  });

  it("manages style proposals and project briefs", () => {
    const storage = makeStorage();
    const proposal = storage.createStyleProposal({
      summary: "Add 2 glossary terms",
      changesJson: JSON.stringify([{ id: "chg_1", type: "glossary_upsert" }]),
    });
    expect(proposal.status).toBe("pending");

    const applied = storage.resolveStyleProposal(proposal.proposalId, "applied");
    expect(applied.status).toBe("applied");
    expect(() => storage.resolveStyleProposal(proposal.proposalId, "rejected")).toThrow(/already applied/);

    expect(storage.getSummaryStats().projectBriefs).toBe(0);
    storage.upsertProjectBrief({
      project: "ALPHA",
      title: "Alpha Brief",
      payloadJson: JSON.stringify({ baseline: "v2.3" }),
      lastDigestMessageTime: "2026-12-20T08:00:00Z",
    });
    expect(storage.getProjectBrief("alpha")?.title).toBe("Alpha Brief");
    expect(storage.listProjectBriefs()).toHaveLength(1);
    expect(storage.getSummaryStats().projectBriefs).toBe(1);
  });
});
