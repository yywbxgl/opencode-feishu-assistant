import type {
  BotIncomingMessageEvent,
  BotMessageHandleResult,
  BotMessageRouter,
} from "../../core/bot-router.js";
import type { LarkCliClient } from "../../core/lark-client.js";
import { createLogger, type Logger } from "../../core/logger.js";
import type { AssistantStorage } from "../../core/storage.js";

export interface BotChatJobRunner {
  runJob(jobId: "inbox-poll" | "archive-sync" | "daily-digest" | "style-review", arg?: string): Promise<string>;
  getStatusSummary(): Promise<string>;
  runSmokeTest?(opts?: {
    sendCards?: boolean;
    maxChats?: number;
    dateLabel?: string;
  }): Promise<string>;
}

const JOB_LABELS: Record<"inbox-poll" | "daily-digest" | "style-review", string> = {
  "inbox-poll": "收件箱巡检",
  "daily-digest": "每日晚报",
  "style-review": "风格复盘",
};

const HELP_TEXT = [
  "【飞书个人助理快捷指令】",
  "- 状态 / status：查看运行状态与待处理草稿",
  "- 草稿 / drafts：列出待审批回复草稿",
  "- 巡检 / triage：立即巡检一次收件箱",
  "- 晚报 [YYYY-MM-DD] / digest：立即生成每日双轨晚报",
  "- 风格 / style：立即运行回复风格与记忆复盘",
  "- 冒烟 / smoke：一键端到端冒烟自检（默认推送 Dry-Run 演练卡片验证实时回调，加“只读”可不发卡）",
  "- 自由问答、群聊深挖或代码排查请直接在 OpenCode 中进行。",
].join("\n");

/**
 * Translate raw scheduler job output into a concise Chinese reply for Bot DM,
 * or return `null` when the job already pushed Feishu card(s) to avoid redundant noise.
 */
export function formatManualJobReply(
  jobId: "inbox-poll" | "daily-digest" | "style-review",
  rawOutput: string,
): string | null {
  const label = JOB_LABELS[jobId];
  const out = rawOutput.trim();
  if (!out) return null;

  if (/^(?:error:|lark-cli failed:|lark-cli API error:)/i.test(out)) {
    const cleanErr = out.replace(/^error:\s*/i, "").trim();
    return `${label}失败：${cleanErr}`;
  }

  if (jobId === "style-review") {
    if (/^pushed stateless style proposal\b/i.test(out)) {
      return null;
    }
    if (/^insufficient samples\b/i.test(out)) {
      return "风格复盘完成：近期有效样本不足，暂无需更新。";
    }
    if (/no incremental changes/i.test(out)) {
      return "风格复盘完成：近期回复与现有风格基本一致，暂无增量建议。";
    }
    if (/^dispatched style review\b/i.test(out)) {
      return "风格复盘已转交后台分析，如有改进建议将推送确认卡片。";
    }
    return `风格复盘完成：${out}`;
  }

  if (jobId === "daily-digest") {
    const hasNotices = /\bnotices=/.test(out);
    if (/^completed stateless digest\b/i.test(out)) {
      const hasProjects = /\bprojects=[1-9]\d*/.test(out);
      const hasPersonal = /\bpersonal=true\b/.test(out);
      if (hasProjects || hasPersonal || hasNotices) {
        return null;
      }
      return "每日晚报完成：暂无可推送的新增内容。";
    }
    if (/^no new project or personal activity\b/i.test(out)) {
      if (hasNotices) return null;
      return "每日晚报：该日期暂无新增项目群讨论或个人工作记录。";
    }
    if (/^dispatched digest\b/i.test(out)) {
      return "每日晚报已转交后台生成，完成后将自动推送卡片。";
    }
    return `每日晚报完成：${out}`;
  }

  // inbox-poll
  const pushedDraftOrNotice = /\b(?:quickDrafted|quick|drafted|atAll)=[1-9]\d*/i.test(out);
  if (/^no new direct messages$/i.test(out)) {
    return "收件箱巡检完成：暂无新的未读私聊或 @消息。";
  }
  if (/^pushed \d+ @all notice/i.test(out)) {
    return null;
  }
  if (/^handled via L1 stateless\b/i.test(out)) {
    if (pushedDraftOrNotice) {
      return null;
    }
    return "收件箱巡检完成：已检查新消息，暂无需要建草稿的事项。";
  }
  const dispatchMatch = out.match(/dispatched (\d+) direct message/i);
  if (dispatchMatch) {
    if (pushedDraftOrNotice) {
      return null;
    }
    return `收件箱巡检完成：发现 ${dispatchMatch[1]} 条需深度研判的消息，正在后台处理，完成后会推送审批卡片。`;
  }
  return `收件箱巡检完成：${out}`;
}

export class BotChatService {
  private readonly storage: AssistantStorage;
  private readonly lark: LarkCliClient;
  private readonly logger: Logger;
  private jobRunner: BotChatJobRunner | null = null;

  constructor(params: {
    storage: AssistantStorage;
    lark: LarkCliClient;
    logger?: Logger;
  }) {
    this.storage = params.storage;
    this.lark = params.lark;
    this.logger = params.logger ?? createLogger("bot-chat");
  }

  attachRuntime(params: { jobRunner: BotChatJobRunner }): void {
    this.jobRunner = params.jobRunner;
  }

  registerHandler(botRouter: BotMessageRouter): void {
    botRouter.setHandler((event) => this.handleOwnerMessage(event));
  }

  private async replyToOwner(text: string, idempotencyKey?: string): Promise<string | null> {
    const identity = await this.lark.getSelfIdentity();
    if (!identity.botAvailable) return null;
    const sent = await this.lark.sendTextAsBot({
      userId: identity.openId,
      text: text.trim().slice(0, 3800),
      idempotencyKey,
    });
    return sent?.message_id ? String(sent.message_id) : null;
  }

  async handleOwnerMessage(event: BotIncomingMessageEvent): Promise<BotMessageHandleResult> {
    const text = event.content.trim();
    if (!text) return { ok: true, ignored: true, reason: "empty_text" };

    const replyKey = event.messageId ? `bot-reply-${event.messageId}` : undefined;

    if (/^(help|帮助|\?|？)$/i.test(text)) {
      await this.replyToOwner(HELP_TEXT, replyKey);
      return { ok: true, replyText: HELP_TEXT };
    }

    if (/^(status|状态)$/i.test(text)) {
      const summary = this.jobRunner
        ? await this.jobRunner.getStatusSummary()
        : "状态查询器尚未就绪。";
      await this.replyToOwner(summary, replyKey);
      return { ok: true, replyText: summary };
    }

    if (/^(drafts|草稿)$/i.test(text)) {
      const { drafts: pending } = this.storage.listDrafts({ status: "pending", limit: 10 });
      const msg =
        pending.length === 0
          ? "当前没有待审批的回复草稿。"
          : [
              `当前共有 ${pending.length} 条待审批草稿：`,
              ...pending.map(
                (d, idx) =>
                  `${idx + 1}. [${d.draftId}] ${d.senderName}（${d.chatName}）：${d.replyText.slice(0, 60)}`,
              ),
            ].join("\n");
      await this.replyToOwner(msg, replyKey);
      return { ok: true, replyText: msg };
    }

    if (/^(triage|巡检)$/i.test(text)) {
      if (!this.jobRunner) {
        const msg = "收件箱巡检失败：调度器未就绪。";
        await this.replyToOwner(msg, replyKey);
        return { ok: false, replyText: msg };
      }
      const out = await this.jobRunner.runJob("inbox-poll");
      const msg = formatManualJobReply("inbox-poll", out);
      if (msg) {
        await this.replyToOwner(msg, replyKey);
      }
      return { ok: !/^error:/i.test(out.trim()), replyText: msg ?? undefined };
    }

    const digestMatch = text.match(/^(?:digest|晚报)(?:\s+(\d{4}-\d{2}-\d{2}))?$/i);
    if (digestMatch) {
      if (!this.jobRunner) {
        const msg = "每日晚报失败：调度器未就绪。";
        await this.replyToOwner(msg, replyKey);
        return { ok: false, replyText: msg };
      }
      const dateLabel = digestMatch[1];
      const out = await this.jobRunner.runJob("daily-digest", dateLabel);
      const msg = formatManualJobReply("daily-digest", out);
      if (msg) {
        await this.replyToOwner(msg, replyKey);
      }
      return { ok: !/^error:/i.test(out.trim()), replyText: msg ?? undefined };
    }

    if (/^(style|风格|风格复盘)$/i.test(text)) {
      if (!this.jobRunner) {
        const msg = "风格复盘失败：调度器未就绪。";
        await this.replyToOwner(msg, replyKey);
        return { ok: false, replyText: msg };
      }
      const out = await this.jobRunner.runJob("style-review");
      const msg = formatManualJobReply("style-review", out);
      if (msg) {
        await this.replyToOwner(msg, replyKey);
      }
      return { ok: !/^error:/i.test(out.trim()), replyText: msg ?? undefined };
    }

    const smokeMatch = text.match(/^(?:smoke|冒烟测试|冒烟|自检)(?:\s+(.*))?$/i);
    if (smokeMatch) {
      if (!this.jobRunner?.runSmokeTest) {
        const msg = "冒烟测试失败：当前运行时未挂载冒烟测试器。";
        await this.replyToOwner(msg, replyKey);
        return { ok: false, replyText: msg };
      }
      const extra = (smokeMatch[1] ?? "").trim();
      const sendCards = !/(?:--no-cards|no-cards|只读|不发卡)/i.test(extra);
      const dateMatch = extra.match(/\b(\d{4}-\d{2}-\d{2})\b/);
      try {
        const reportText = await this.jobRunner.runSmokeTest({
          sendCards,
          dateLabel: dateMatch?.[1],
        });
        await this.replyToOwner(reportText, replyKey);
        return { ok: !reportText.includes("存在失败项"), replyText: reportText };
      } catch (err) {
        const errMsg = `冒烟测试失败：${err instanceof Error ? err.message : String(err)}`;
        this.logger.warn("Bot smoke command failed", { error: errMsg });
        await this.replyToOwner(errMsg, replyKey);
        return { ok: false, replyText: errMsg };
      }
    }

    const hint =
      "机器人私聊仅支持快捷指令（状态 / 草稿 / 巡检 / 晚报 / 风格 / 冒烟 / 帮助）。如需自由问答、检索群聊或深度排查，请直接在 OpenCode 中进行。";
    await this.replyToOwner(hint, replyKey);
    return { ok: true, replyText: hint };
  }
}
