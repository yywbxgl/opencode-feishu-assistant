import { afterEach, describe, expect, it } from "vitest";
import { AssistantStorage } from "../src/core/storage.js";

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
        tier: "P0",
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
        tier: "P0",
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
          tier: "P0",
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

    const pruned = storage.pruneExpiredArchiveMessages(60, Date.parse("2026-12-26T00:00:00Z"));
    expect(pruned).toBe(1);
    expect(storage.searchArchiveMessages({ project: "ALPHA" })).toHaveLength(1);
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

    storage.upsertProjectBrief({
      project: "ALPHA",
      title: "Alpha Brief",
      payloadJson: JSON.stringify({ baseline: "v2.3" }),
      lastDigestMessageTime: "2026-12-20T08:00:00Z",
      wikiNodeToken: "wikcn123",
      wikiUrl: "https://example.feishu.cn/wiki/wikcn123",
    });
    expect(storage.getProjectBrief("alpha")?.title).toBe("Alpha Brief");
    expect(storage.listProjectBriefs()).toHaveLength(1);
  });
});
