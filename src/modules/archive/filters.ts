export interface ArchiveChatTarget {
  chatId: string;
  name: string;
  project: string;
}

import type { ArchivedChatMessage } from "../../core/storage.js";

const LOW_SIGNAL_EXACT = new Set([
  "ok",
  "okay",
  "ok!",
  "ok.",
  "好的",
  "好",
  "好哒",
  "好滴",
  "好嘞",
  "收到",
  "收到!",
  "收到！",
  "收到。",
  "谢谢",
  "感谢",
  "多谢",
  "thx",
  "thanks",
  "thank you",
  "明白了",
  "了解",
  "知道了",
  "辛苦了",
  "辛苦",
  "+1",
  "1",
  "嗯",
  "嗯嗯",
  "行",
  "可以",
  "没问题",
  "赞",
  "👍",
  "👌",
  "🙏",
  "🎉",
]);

const ONLY_PLACEHOLDER_RE =
  /^(?:\[(?:图片|表情|视频|语音|文件|sticker|image|emoji|video call|invalid text json|ok|赞|强|玫瑰|握手|抱拳|比心|鼓掌|微笑|害羞|偷笑|呲牙|捂脸|笑哭|加油|收到)(?::[^\]]*)?\]|!\[[^\]]*\]\([^)]*\)|<at\b[^>]*>.*?<\/at>|@\S+|❤️|\s|[.。!！?？,，~～+1👍👌🙏🎉])+$/i;

export function isBotSender(sender: unknown): boolean {
  if (!sender || typeof sender !== "object") return false;
  const s = sender as Record<string, unknown>;
  const senderType = String(s.sender_type ?? "").toLowerCase();
  if (senderType === "app" || senderType === "bot") return true;
  const idType = String(s.id_type ?? "").toLowerCase();
  if (idType === "app_id") return true;
  if (Boolean(s.is_agent)) return true;
  const id = String(s.id ?? "");
  if (id.startsWith("cli_")) return true;
  return false;
}

export function isNoiseMessage(content: string, msgType = "text"): boolean {
  if (["sticker", "system", "video_chat"].includes(msgType)) {
    return true;
  }
  if (msgType === "image") {
    return false;
  }
  const stripped = content.trim();
  if (!stripped) return true;

  const cleaned = stripped
    .replace(/<at\b[^>]*>.*?<\/at>/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/(?:^|\s)@\S+/g, "")
    .trim();

  const normalized = cleaned.toLowerCase().replace(/^[\s.。!！?？,，~～]+|[\s.。!！?？,，~～]+$/g, "");
  if (!normalized) return true;
  if (LOW_SIGNAL_EXACT.has(normalized)) return true;

  const parts = normalized.split(/[\s,，.。!！?？、;；~～]+/).filter(Boolean);
  if (parts.length > 0 && parts.every((p) => LOW_SIGNAL_EXACT.has(p))) {
    return true;
  }
  if (ONLY_PLACEHOLDER_RE.test(stripped)) {
    return true;
  }
  return false;
}

export function parseTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  const str = String(raw ?? "").trim();
  if (!str) return 0;
  if (/^\d+$/.test(str)) {
    const n = Number(str);
    return n > 1e12 ? n : n * 1000;
  }
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function normalizeArchivedMessage(
  raw: Record<string, unknown>,
  chat: ArchiveChatTarget,
  noiseFilterEnabled: boolean,
): ArchivedChatMessage | null {
  const messageId = String(raw.message_id ?? "").trim();
  if (!messageId) return null;

  const sender = (raw.sender && typeof raw.sender === "object"
    ? raw.sender
    : {}) as Record<string, unknown>;
  const msgType = String(raw.msg_type ?? "text");
  const content = String(raw.content ?? "");
  const createTime = String(raw.create_time ?? "");
  const createTimeMs = parseTimestampMs(raw.create_time);

  const replyTo = raw.reply_to
    ? String(raw.reply_to).trim() || null
    : raw.parent_id
      ? String(raw.parent_id).trim() || null
      : null;

  return {
    messageId,
    chatId: chat.chatId,
    chatName: chat.name,
    project: chat.project,
    senderId: String(sender.id ?? ""),
    senderName: String(sender.name ?? sender.id ?? "Unknown"),
    senderType: String(sender.sender_type ?? "user"),
    msgType,
    createTime,
    createTimeMs,
    threadId: raw.thread_id ? String(raw.thread_id) : null,
    replyTo,
    content,
    appLink: String(raw.message_app_link ?? ""),
    isNoise: noiseFilterEnabled ? isNoiseMessage(content, msgType) : false,
  };
}
