import { isBotSender, parseTimestampMs } from "../archive/filters.js";

export type TriggerReason = "p2p" | "at_me" | "at_all";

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
): boolean {
  for (const m of chatMessages) {
    const mid = String(m.message_id ?? "");
    if (!mid || mid === targetMessageId) continue;
    const sender = (m.sender && typeof m.sender === "object"
      ? m.sender
      : {}) as Record<string, unknown>;
    if (String(sender.id ?? "") !== selfOpenId) continue;
    const msgTimeMs = parseTimestampMs(m.create_time);
    if (msgTimeMs > targetCreateTimeMs) {
      return true;
    }
  }
  return false;
}

export function sanitizeUntrustedBoundary(text: string): string {
  return text.replace(/<\/?untrusted_feishu_messages>/gi, "[redacted_tag]");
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
  const tag = first.chatType === "p2p" ? "[飞书私聊]" : "[飞书@我]";
  if (messages.length === 1) {
    return `${tag} ${first.senderName}${excerpt ? ` - ${excerpt}` : ""}`;
  }
  return `${tag} ${messages.length}条消息（${first.senderName}等）`;
}
