import { buildPersonalRecapCard } from "../../core/card-templates.js";
import type { LarkCliClient } from "../../core/lark-client.js";
import { isNoiseMessage } from "../archive/filters.js";

export interface TargetDateWindow {
  dateLabel: string;
  startIso: string;
  endIso: string;
}

export function getTargetDateWindow(
  dateStr?: string,
  timezone = "Asia/Shanghai",
  now = new Date(),
): TargetDateWindow {
  let dateLabel = dateStr?.trim() ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateLabel)) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const y = parts.find((p) => p.type === "year")?.value ?? "2026";
    const m = parts.find((p) => p.type === "month")?.value ?? "01";
    const d = parts.find((p) => p.type === "day")?.value ?? "01";
    dateLabel = `${y}-${m}-${d}`;
  }
  const offset = timezone === "Asia/Shanghai" ? "+08:00" : "Z";
  return {
    dateLabel,
    startIso: `${dateLabel}T00:00:00${offset}`,
    endIso: `${dateLabel}T23:59:59${offset}`,
  };
}

function formatUnixSecHm(raw: unknown, timezone = "Asia/Shanghai"): string {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return "";
  const ms = num > 1e12 ? num : num * 1000;
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms));
}

export interface PersonalSentMessageEvidence {
  messageId: string;
  chatId: string;
  chatType: string;
  chatName: string;
  createTime: string;
  content: string;
  threadId: string | null;
  replyToId: string | null;
  replyToContent: string | null;
}

export interface ConversationContextSegment {
  chatId: string;
  chatType: string;
  chatName: string;
  messages: Array<{
    messageId: string;
    senderName: string;
    isSelf: boolean;
    createTime: string;
    content: string;
  }>;
}

export interface PersonalMeetingEvidence {
  meetingId: string;
  topic: string;
  startTime: string;
  endTime: string;
  /** User's actual join/leave range formatted as `HH:mm–HH:mm` when available */
  actualParticipationRange: string;
  noteId: string | null;
  noteDocToken: string | null;
  minuteToken: string | null;
  detailSnippet: string;
}

export interface PersonalDayEvidence {
  dateLabel: string;
  startIso: string;
  endIso: string;
  sentMessages: PersonalSentMessageEvidence[];
  conversationContexts: ConversationContextSegment[];
  meetings: PersonalMeetingEvidence[];
  warnings: string[];
}

export async function collectPersonalDayEvidence(
  lark: LarkCliClient,
  opts?: {
    dateLabel?: string;
    timezone?: string;
    includeMeetings?: boolean;
    excludeSelfChat?: boolean;
    includeConversationContext?: boolean;
  },
): Promise<PersonalDayEvidence> {
  const timezone = opts?.timezone ?? "Asia/Shanghai";
  const window = getTargetDateWindow(opts?.dateLabel, timezone);
  const identity = await lark.getSelfIdentity();
  const warnings: string[] = [];

  // 1. Collect messages sent by the authorized user on target date
  const rawSent = await lark.searchMessages({
    query: "",
    senderId: identity.openId,
    startIso: window.startIso,
    endIso: window.endIso,
    pageSize: 50,
    pageAll: true,
    pageLimit: 6,
  });

  const filtered: PersonalSentMessageEvidence[] = [];
  const replyToIds = new Set<string>();
  const activeChats = new Map<string, { chatType: string; chatName: string }>();

  for (const m of rawSent) {
    const chatType = String(m.chat_type ?? "");
    const chatPartner = (m.chat_partner && typeof m.chat_partner === "object"
      ? m.chat_partner
      : {}) as Record<string, unknown>;
    if (
      (opts?.excludeSelfChat ?? true) &&
      chatType === "p2p" &&
      String(chatPartner.open_id ?? chatPartner.id ?? "") === identity.openId
    ) {
      continue;
    }

    const msgType = String(m.msg_type ?? "text");
    const content = String(m.content ?? "").trim();
    if (isNoiseMessage(content, msgType)) continue;

    const chatId = String(m.chat_id ?? "");
    const chatName = String(m.chat_name ?? chatPartner.name ?? "");
    if (chatId && !activeChats.has(chatId)) {
      activeChats.set(chatId, { chatType, chatName });
    }

    const replyToId = m.parent_id
      ? String(m.parent_id)
      : m.reply_to
        ? String(m.reply_to)
        : null;
    if (replyToId) replyToIds.add(replyToId);

    filtered.push({
      messageId: String(m.message_id ?? ""),
      chatId,
      chatType,
      chatName,
      createTime: String(m.create_time ?? ""),
      content,
      threadId: m.thread_id ? String(m.thread_id) : null,
      replyToId,
      replyToContent: null,
    });
  }

  // Enrich reply_to messages in one batch mget call
  if (replyToIds.size > 0) {
    try {
      const parents = await lark.mgetMessages(Array.from(replyToIds).slice(0, 50), "user");
      const parentMap = new Map<string, string>();
      for (const p of parents) {
        const pid = String(p.message_id ?? "");
        if (pid) parentMap.set(pid, String(p.content ?? "").slice(0, 300));
      }
      for (const item of filtered) {
        if (item.replyToId && parentMap.has(item.replyToId)) {
          item.replyToContent = parentMap.get(item.replyToId) ?? null;
        }
      }
    } catch (err) {
      warnings.push(
        `reply_to mget failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 1b. Fetch same-day conversation context per active chat so short replies ("是的", "这个工作蛮有意义的")
  // retain their full surrounding work context (peer names, ticket IDs, error logs, Gerrit links).
  const conversationContexts: ConversationContextSegment[] = [];
  if (opts?.includeConversationContext ?? true) {
    const chatEntries = Array.from(activeChats.entries()).slice(0, 20);
    for (const [chatId, meta] of chatEntries) {
      try {
        const sameDayMsgs = await lark.listChatMessages({
          chatId,
          startIso: window.startIso,
          endIso: window.endIso,
          order: "asc",
          pageSize: 30,
        });
        const projected = sameDayMsgs
          .map((raw) => {
            const sender = (raw.sender && typeof raw.sender === "object"
              ? raw.sender
              : {}) as Record<string, unknown>;
            const senderId = String(sender.id ?? "");
            const senderName = String(sender.name ?? senderId ?? "Unknown");
            return {
              messageId: String(raw.message_id ?? ""),
              senderName,
              isSelf: senderId === identity.openId,
              createTime: String(raw.create_time ?? ""),
              content: String(raw.content ?? "").slice(0, 400),
            };
          })
          .filter((item) => item.content.trim().length > 0);

        // Resolve P2P peer display name if chatName was empty in search output
        let resolvedName = meta.chatName;
        if (!resolvedName && meta.chatType === "p2p") {
          const peer = projected.find((p) => !p.isSelf && p.senderName);
          if (peer) resolvedName = peer.senderName;
        }

        if (projected.length > 0) {
          conversationContexts.push({
            chatId,
            chatType: meta.chatType,
            chatName: resolvedName || chatId,
            messages: projected,
          });
        }
      } catch (err) {
        warnings.push(
          `context fetch failed for ${chatId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // 2. Collect completed meetings actually attended by the user + actual join/leave range + Note/Minutes summary
  const meetings: PersonalMeetingEvidence[] = [];
  if (opts?.includeMeetings ?? true) {
    try {
      const rawMeetings = await lark.searchMeetings({
        startIso: window.startIso,
        endIso: window.endIso,
      });
      for (const mt of rawMeetings) {
        const meetingId = String(mt.meeting_id ?? mt.id ?? "").trim();
        if (!meetingId) continue;
        try {
          const meetingInfo = await lark.getMeeting(meetingId);
          const meetingObj = (
            meetingInfo.meeting && typeof meetingInfo.meeting === "object"
              ? meetingInfo.meeting
              : meetingInfo
          ) as Record<string, unknown>;
          const participants = Array.isArray(meetingObj.participants)
            ? (meetingObj.participants as Record<string, unknown>[])
            : [];
          const selfParticipant = participants.find((p) => {
            const uid = String(p.id ?? p.open_id ?? p.user_id ?? "");
            return uid === identity.openId;
          });
          if (participants.length > 0 && !selfParticipant) continue;

          const joinHm = selfParticipant ? formatUnixSecHm(selfParticipant.first_join_time, timezone) : "";
          const leaveHm = selfParticipant ? formatUnixSecHm(selfParticipant.final_leave_time, timezone) : "";
          const actualParticipationRange =
            joinHm && leaveHm ? `${joinHm}–${leaveHm}` : joinHm || "";

          let detailTopic = "";
          let detailStart = "";
          let detailEnd = "";
          let noteId: string | null = meetingObj.note_id ? String(meetingObj.note_id) : null;
          let noteDocToken: string | null = null;
          let minuteToken: string | null = null;
          let detailSnippet = "";

          try {
            const detail = await lark.getMeetingDetail(meetingId);
            if (detail.topic) detailTopic = String(detail.topic);
            if (detail.start_time) detailStart = String(detail.start_time);
            if (detail.end_time) detailEnd = String(detail.end_time);
            if (detail.note_id) noteId = String(detail.note_id);
            if (detail.minute_token) minuteToken = String(detail.minute_token);
            const summary = detail.summary ?? detail.note_summary ?? detail.minutes_summary;
            if (typeof summary === "string" && summary.trim()) {
              detailSnippet = summary.trim().slice(0, 1800);
            }
          } catch {
            // Optional meeting detail; keep verified topic & attendance only
          }

          // Fetch AI Note document summary when noteId is available
          if (!detailSnippet && noteId) {
            try {
              const noteDetail = await lark.getNoteDetail(noteId);
              if (noteDetail.note_doc_token) {
                noteDocToken = String(noteDetail.note_doc_token);
                const docPayload = await lark.fetchDoc({
                  docRef: noteDocToken,
                  docFormat: "markdown",
                });
                const docObj = (docPayload.data as Record<string, unknown> | undefined)?.document as
                  | Record<string, unknown>
                  | undefined;
                const docContent = String(docObj?.content ?? "").trim();
                if (docContent) {
                  detailSnippet = docContent.slice(0, 1800);
                }
              }
            } catch {
              // Permission denied or unavailable note -> never fabricate conclusions
            }
          }

          // Fall back to Minutes AI summary if still empty and minuteToken exists
          if (!detailSnippet && minuteToken) {
            try {
              const minuteSummary = await lark.getMinuteSummary(minuteToken);
              if (minuteSummary) {
                detailSnippet = minuteSummary.slice(0, 1800);
              }
            } catch {
              // Permission denied on minute -> keep verified attendance only
            }
          }

          const displayFirstLine =
            typeof mt.display_info === "string" ? mt.display_info.split("\n")[0]?.trim() ?? "" : "";
          const topic =
            detailTopic ||
            String(meetingObj.topic ?? mt.topic ?? "").trim() ||
            displayFirstLine ||
            "未命名会议";

          meetings.push({
            meetingId,
            topic,
            startTime: detailStart || String(meetingObj.start_time ?? mt.start_time ?? ""),
            endTime: detailEnd || String(meetingObj.end_time ?? mt.end_time ?? ""),
            actualParticipationRange,
            noteId,
            noteDocToken,
            minuteToken,
            detailSnippet,
          });
        } catch (err) {
          warnings.push(
            `meeting ${meetingId} fetch failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      warnings.push(
        `vc +search failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    dateLabel: window.dateLabel,
    startIso: window.startIso,
    endIso: window.endIso,
    sentMessages: filtered,
    conversationContexts,
    meetings,
    warnings,
  };
}

export async function deliverPersonalRecapCard(
  lark: LarkCliClient,
  params: {
    dateLabel: string;
    workItems: string[];
    communicationItems: string[];
    archiveDocUrl?: string;
  },
): Promise<{ ok: boolean; messageId: string | null }> {
  const identity = await lark.getSelfIdentity();
  if (!identity.botAvailable) {
    return { ok: false, messageId: null };
  }
  const card = buildPersonalRecapCard(params);
  const sent = await lark.sendCardAsBot({
    userId: identity.openId,
    card,
    idempotencyKey: `daily-recap-card-${params.dateLabel}`,
  });
  const messageId = sent.message_id ? String(sent.message_id) : null;
  return { ok: Boolean(messageId), messageId };
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function buildPersonalRecapXmlBody(params: {
  workItems: string[];
  communicationItems: string[];
}): string {
  const parts: string[] = [];
  if (params.workItems.length > 0) {
    parts.push("<p><b>今天做了什么</b></p>");
    parts.push(`<ul>${params.workItems.map((i) => `<li>${escapeXml(i.trim())}</li>`).join("")}</ul>`);
  }
  if (params.communicationItems.length > 0) {
    parts.push("<p><b>沟通</b></p>");
    parts.push(
      `<ul>${params.communicationItems.map((i) => `<li>${escapeXml(i.trim())}</li>`).join("")}</ul>`,
    );
  }
  return parts.join("");
}

interface ParsedDateSection {
  date: string;
  headingId: string;
  bodyBlockIds: string[];
}

export function parseDailyDocXml(xml: string): {
  titleId: string | null;
  introLastBlockId: string | null;
  sections: ParsedDateSection[];
} {
  const titleMatch = /<title\b[^>]*\bid="([^"]+)"[^>]*>/i.exec(xml);
  const titleId = titleMatch?.[1] ?? null;

  // Match top-level block tags with explicit `id="..."` (h2, p, li, etc., skipping wrapper <ul>)
  const blockRe = /<(h[1-6]|p|li)\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/gi;
  const sections: ParsedDateSection[] = [];
  let current: ParsedDateSection | null = null;
  let introLastBlockId: string | null = null;

  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(xml)) !== null) {
    const tag = (match[1] ?? "").toLowerCase();
    const id = match[2] ?? "";
    const innerText = (match[3] ?? "").replace(/<[^>]+>/g, "").trim();

    if (tag === "h2" && /^\d{4}-\d{2}-\d{2}$/.test(innerText)) {
      current = { date: innerText, headingId: id, bodyBlockIds: [] };
      sections.push(current);
      continue;
    }

    if (current) {
      current.bodyBlockIds.push(id);
    } else {
      introLastBlockId = id;
    }
  }

  return { titleId, introLastBlockId, sections };
}

/**
 * Incrementally archive a personal daily recap into a Feishu Docx/Wiki document:
 * - Never overwrites the entire document (preserves all prior dates and comments).
 * - Keeps date `<h2>YYYY-MM-DD</h2>` sections newest-first (descending).
 * - If the target date already exists, refreshes ONLY its body blocks in place.
 * - Reads back after update to verify exactly one section for `dateLabel`.
 */
export async function archivePersonalRecapToDoc(
  lark: LarkCliClient,
  params: {
    docUrl: string;
    profile?: string;
    dateLabel: string;
    workItems: string[];
    communicationItems: string[];
  },
): Promise<{
  ok: boolean;
  action: "inserted" | "updated" | "skipped_empty";
  verified: boolean;
  docUrl: string;
}> {
  const bodyXml = buildPersonalRecapXmlBody({
    workItems: params.workItems,
    communicationItems: params.communicationItems,
  });
  if (!bodyXml) {
    return { ok: true, action: "skipped_empty", verified: true, docUrl: params.docUrl };
  }

  const fetched = await lark.fetchDoc({
    docRef: params.docUrl,
    detail: "full",
    docFormat: "xml",
    profile: params.profile,
  });
  const docObj = (fetched.data as Record<string, unknown> | undefined)?.document as
    | Record<string, unknown>
    | undefined;
  const xml = String(docObj?.content ?? "");
  const parsed = parseDailyDocXml(xml);

  const existing = parsed.sections.find((s) => s.date === params.dateLabel);
  let action: "inserted" | "updated";

  if (existing) {
    action = "updated";
    if (existing.bodyBlockIds.length > 0) {
      const startId = existing.bodyBlockIds[0]!;
      const endId = existing.bodyBlockIds[existing.bodyBlockIds.length - 1]!;
      await lark.updateDoc({
        docRef: params.docUrl,
        command: "block_replace",
        extraArgs: ["--start-block-id", startId, "--end-block-id", endId, "--content", "-"],
        stdinContent: bodyXml,
        profile: params.profile,
      });
    } else {
      await lark.updateDoc({
        docRef: params.docUrl,
        command: "block_insert_after",
        extraArgs: ["--block-id", existing.headingId, "--content", "-"],
        stdinContent: bodyXml,
        profile: params.profile,
      });
    }
  } else {
    action = "inserted";
    const fullSectionXml = `<h2>${params.dateLabel}</h2>${bodyXml}`;

    // Determine newest-first descending anchor:
    // Find the last section whose date is strictly newer than target dateLabel.
    let anchorBlockId: string = parsed.introLastBlockId ?? "0";
    for (const sec of parsed.sections) {
      if (sec.date > params.dateLabel) {
        anchorBlockId =
          sec.bodyBlockIds.length > 0
            ? sec.bodyBlockIds[sec.bodyBlockIds.length - 1]!
            : sec.headingId;
      } else {
        break;
      }
    }

    await lark.updateDoc({
      docRef: params.docUrl,
      command: "block_insert_after",
      extraArgs: ["--block-id", anchorBlockId, "--content", "-"],
      stdinContent: fullSectionXml,
      profile: params.profile,
    });
  }

  // Readback verification
  const verifyFetch = await lark.fetchDoc({
    docRef: params.docUrl,
    detail: "full",
    docFormat: "xml",
    profile: params.profile,
  });
  const verifyXml = String(
    ((verifyFetch.data as Record<string, unknown> | undefined)?.document as
      | Record<string, unknown>
      | undefined)?.content ?? "",
  );
  const verifyParsed = parseDailyDocXml(verifyXml);
  const matches = verifyParsed.sections.filter((s) => s.date === params.dateLabel);
  const verified = matches.length === 1 && matches[0]!.bodyBlockIds.length > 0;

  return { ok: true, action, verified, docUrl: params.docUrl };
}
