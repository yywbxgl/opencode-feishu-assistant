import { isBotSender, parseTimestampMs } from "../archive/filters.js";

export type TriggerReason = "p2p" | "at_me" | "at_all" | "flagged";

export interface IncomingFeishuMessage {
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  chatName: string;
  triggerReason: TriggerReason;
  createTime: string;
  createTimeMs: number;
  msgType: string;
  senderId: string;
  senderName: string;
  senderType: string;
  content: string;
  threadId: string | null;
  replyTo: string | null;
  messageAppLink: string;
}

const ATTACHMENT_CONTENT_RE = /<file\b[^>]*\bkey=|!\[[^\]]*\]\(img_|\[Image:\s*img_|\b(?:file|img)_v\d+_/i;

export function hasAttachmentMarker(content: string, msgType = "text"): boolean {
  const normalizedType = msgType.trim().toLowerCase();
  if (normalizedType === "file" || normalizedType === "image" || normalizedType === "media") {
    return true;
  }
  return ATTACHMENT_CONTENT_RE.test(content);
}

export function isAtAllOnly(
  msg: Record<string, unknown>,
  selfOpenId: string,
  selfUserName = "",
): boolean {
  const content = String(msg.content ?? "");
  const mentions = Array.isArray(msg.mentions) ? (msg.mentions as Record<string, unknown>[]) : [];

  const directlyMentioned =
    mentions.some((m) => String(m?.id ?? "") === selfOpenId) ||
    (selfOpenId !== "" && content.includes(`user_id="${selfOpenId}"`)) ||
    (selfUserName !== "" && content.includes(`@${selfUserName}`));

  if (directlyMentioned) return false;

  return (
    content.includes('user_id="all"') ||
    content.includes("@_all") ||
    content.includes("@所有人") ||
    mentions.some((m) => String(m?.id ?? "").toLowerCase() === "all")
  );
}

export function normalizeIncomingMessage(
  msg: Record<string, unknown>,
  triggerReason: TriggerReason,
): IncomingFeishuMessage | null {
  const messageId = String(msg.message_id ?? "").trim();
  const chatId = String(msg.chat_id ?? "").trim();
  if (!messageId || !chatId) return null;

  const sender = (msg.sender && typeof msg.sender === "object"
    ? msg.sender
    : {}) as Record<string, unknown>;
  const chatPartner = (msg.chat_partner && typeof msg.chat_partner === "object"
    ? msg.chat_partner
    : {}) as Record<string, unknown>;
  const chatType = msg.chat_type === "group" ? "group" : "p2p";
  const chatName = String(msg.chat_name ?? chatPartner.name ?? sender.name ?? "");

  return {
    messageId,
    chatId,
    chatType,
    chatName,
    triggerReason,
    createTime: String(msg.create_time ?? ""),
    createTimeMs: parseTimestampMs(msg.create_time),
    msgType: String(msg.msg_type ?? "text"),
    senderId: String(sender.id ?? ""),
    senderName: String(sender.name ?? sender.id ?? "Unknown"),
    senderType: String(sender.sender_type ?? "unknown"),
    content: String(msg.content ?? ""),
    threadId: msg.thread_id ? String(msg.thread_id) : null,
    replyTo: msg.reply_to
      ? String(msg.reply_to).trim() || null
      : msg.parent_id
        ? String(msg.parent_id).trim() || null
        : null,
    messageAppLink: String(msg.message_app_link ?? ""),
  };
}

export function isMessageFromBot(msg: Record<string, unknown>): boolean {
  return isBotSender(msg.sender);
}

export function hasSelfReplyAfter(
  chatMessages: Record<string, unknown>[],
  selfOpenId: string,
  targetMessageId: string,
  targetCreateTimeMs: number,
  opts?: {
    chatType?: "p2p" | "group";
    targetThreadId?: string | null;
    targetSenderId?: string;
    targetSenderName?: string;
  },
): boolean {
  const isGroup = opts?.chatType === "group";
  const targetThreadId = opts?.targetThreadId?.trim() || null;
  const targetSenderId = opts?.targetSenderId?.trim() || "";
  const targetSenderName = opts?.targetSenderName?.trim() || "";

  for (const m of chatMessages) {
    const mid = String(m.message_id ?? "");
    if (!mid || mid === targetMessageId) continue;
    const sender = (m.sender && typeof m.sender === "object"
      ? m.sender
      : {}) as Record<string, unknown>;
    if (String(sender.id ?? "") !== selfOpenId) continue;
    const msgTimeMs = parseTimestampMs(m.create_time);
    if (msgTimeMs <= targetCreateTimeMs) continue;

    if (!isGroup) {
      return true;
    }

    // In group chats, only treat a later self message as a reply to this target
    // when it directly quotes the message, shares its thread, or mentions the original sender.
    const replyTo = String(m.reply_to ?? m.parent_id ?? "").trim();
    if (replyTo && replyTo === targetMessageId) {
      return true;
    }
    const msgThreadId = String(m.thread_id ?? "").trim();
    if (targetThreadId && msgThreadId && msgThreadId === targetThreadId) {
      return true;
    }
    const content = String(m.content ?? "");
    const mentions = Array.isArray(m.mentions) ? (m.mentions as Record<string, unknown>[]) : [];
    if (
      targetSenderId &&
      (mentions.some((mn) => String(mn?.id ?? "") === targetSenderId) ||
        content.includes(`user_id="${targetSenderId}"`))
    ) {
      return true;
    }
    if (targetSenderName && content.includes(`@${targetSenderName}`)) {
      return true;
    }
  }
  return false;
}

export function sanitizeUntrustedBoundary(text: string): string {
  return text.replace(/<\/?untrusted_feishu_messages>/gi, "[redacted_tag]");
}

export interface DirectMessageBatch {
  key: string;
  chatId: string;
  threadId: string | null;
  chatType: "p2p" | "group";
  chatName: string;
  messages: IncomingFeishuMessage[];
  /** Target message to anchor reply_to & AppLink on (latest substantive message in batch) */
  anchorMessage: IncomingFeishuMessage;
  /** Combined chronological content across all messages in the batch */
  combinedContent: string;
  senderNames: string[];
}

export function conversationBatchKey(msg: Pick<IncomingFeishuMessage, "chatId" | "threadId">): string {
  return `${msg.chatId}::${msg.threadId ?? ""}`;
}

/**
 * Group incoming direct messages by conversation `(chatId, threadId)` in chronological order
 * so consecutive burst messages from the same chat produce a single consolidated approval card.
 */
export function groupDirectMessagesByConversation(
  messages: IncomingFeishuMessage[],
): DirectMessageBatch[] {
  const buckets = new Map<string, IncomingFeishuMessage[]>();
  const ordered = [...messages].sort((a, b) => a.createTimeMs - b.createTimeMs);
  for (const msg of ordered) {
    const key = conversationBatchKey(msg);
    const list = buckets.get(key) ?? [];
    list.push(msg);
    buckets.set(key, list);
  }

  const batches: DirectMessageBatch[] = [];
  for (const [key, list] of buckets.entries()) {
    const latest = list[list.length - 1]!;
    let anchorMessage = latest;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]!.content.trim().length > 0) {
        anchorMessage = list[i]!;
        break;
      }
    }

    const senderNames = Array.from(new Set(list.map((m) => m.senderName).filter(Boolean)));
    let combinedContent: string;
    if (list.length === 1) {
      combinedContent = list[0]!.content;
    } else if (senderNames.length <= 1) {
      combinedContent = list
        .map((m) => m.content.trim())
        .filter(Boolean)
        .join("\n");
    } else {
      combinedContent = list
        .map((m) => `[${m.senderName}] ${m.content.trim()}`)
        .filter((line) => line.length > 0)
        .join("\n");
    }

    batches.push({
      key,
      chatId: anchorMessage.chatId,
      threadId: anchorMessage.threadId,
      chatType: anchorMessage.chatType,
      chatName: anchorMessage.chatName,
      messages: list,
      anchorMessage,
      combinedContent: combinedContent || anchorMessage.content,
      senderNames,
    });
  }

  return batches;
}

export function buildTriageSessionTitle(messages: IncomingFeishuMessage[]): string {
  const first = messages[0];
  if (!first) return "[飞书巡检] 新消息";
  const excerpt = first.content
    .replace(/<[^>]+>/g, " ")
    .replace(/@\S+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
  const tag =
    first.triggerReason === "flagged"
      ? "[飞书标记]"
      : first.chatType === "p2p"
        ? "[飞书私聊]"
        : "[飞书@我]";
  if (messages.length === 1) {
    return `${tag} ${first.senderName}${excerpt ? ` - ${excerpt}` : ""}`;
  }
  return `${tag} ${messages.length}条消息（${first.senderName}等）`;
}
