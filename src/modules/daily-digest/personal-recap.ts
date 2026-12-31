import crypto from "node:crypto";
import { buildPersonalRecapCard } from "../../core/card-templates.js";
import type { LarkCliClient } from "../../core/lark-client.js";
import type { PersonalRecapItem } from "../../core/memory-files.js";
import { isBotSender, isNoiseMessage } from "../archive/filters.js";

function isBotChatPartner(chatPartner: Record<string, unknown>, selfAppId = ""): boolean {
  if (isBotSender(chatPartner)) return true;
  const partnerType = String(chatPartner.type ?? chatPartner.user_type ?? "").toLowerCase();
  if (partnerType === "bot" || partnerType === "app") return true;
  if (Boolean(chatPartner.is_bot)) return true;
  const partnerId = String(chatPartner.open_id ?? chatPartner.id ?? chatPartner.app_id ?? "");
  if (partnerId.startsWith("cli_")) return true;
  if (selfAppId && partnerId === selfAppId) return true;
  return false;
}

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
    excludeBotChats?: boolean;
    includeConversationContext?: boolean;
  },
): Promise<PersonalDayEvidence> {
  const timezone = opts?.timezone ?? "Asia/Shanghai";
  const window = getTargetDateWindow(opts?.dateLabel, timezone);
  const identity = await lark.getSelfIdentity();
  const warnings: string[] = [];
  const excludeBotChats = opts?.excludeBotChats ?? true;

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

  let filtered: PersonalSentMessageEvidence[] = [];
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
    if (excludeBotChats && chatType === "p2p" && isBotChatPartner(chatPartner, identity.appId)) {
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
  const botP2pChatIds = new Set<string>();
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

        // Layer-2 bot DM detection: if a P2P chat contains any reply from a bot sender,
        // exclude the entire bot DM (e.g. assistant quick commands like "冒烟"/"状态") from personal work recap.
        if (
          excludeBotChats &&
          meta.chatType === "p2p" &&
          sameDayMsgs.some((raw) => {
            const sender = (raw.sender && typeof raw.sender === "object"
              ? raw.sender
              : {}) as Record<string, unknown>;
            return String(sender.id ?? "") !== identity.openId && isBotSender(sender);
          })
        ) {
          botP2pChatIds.add(chatId);
          continue;
        }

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

  if (botP2pChatIds.size > 0) {
    filtered = filtered.filter((item) => !botP2pChatIds.has(item.chatId));
  }

  // 2. Collect completed meetings actually attended by the user + Note/Minutes summary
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

          let detailTopic = "";
          let noteId: string | null = meetingObj.note_id ? String(meetingObj.note_id) : null;
          let noteDocToken: string | null = null;
          let minuteToken: string | null = null;
          let detailSnippet = "";

          try {
            const detail = await lark.getMeetingDetail(meetingId);
            if (detail.topic) detailTopic = String(detail.topic);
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
    items: PersonalRecapItem[];
  },
): Promise<{ ok: boolean; messageId: string | null }> {
  const identity = await lark.getSelfIdentity();
  if (!identity.botAvailable) {
    return { ok: false, messageId: null };
  }
  const card = buildPersonalRecapCard(params);
  const contentHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(card))
    .digest("hex")
    .slice(0, 10);
  const sent = await lark.sendCardAsBot({
    userId: identity.openId,
    card,
    idempotencyKey: `daily-recap-${params.dateLabel}-${contentHash}`,
  });
  const messageId = sent.message_id ? String(sent.message_id) : null;
  return { ok: Boolean(messageId), messageId };
}
