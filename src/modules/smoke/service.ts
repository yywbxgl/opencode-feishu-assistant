import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ConfigStore } from "../../config/store.js";
import type {
  CardActionResult,
  CardActionRouter,
  CardCallbackEvent,
} from "../../core/card-router.js";
import {
  buildAtAllNoticeCard,
  buildPendingApprovalCard,
  buildPersonalRecapCard,
  buildProjectEveningBriefCard,
  buildResolvedDraftCard,
  buildResolvedStyleProposalCard,
  buildStyleProposalCard,
  type StyleProposalCardChange,
} from "../../core/card-templates.js";
import { validateFeishuCard20 } from "../../core/card-validator.js";
import type { CognitiveRuntime } from "../../core/cognition.js";
import type { LarkCliClient, SelfIdentity } from "../../core/lark-client.js";
import { createLogger, type Logger } from "../../core/logger.js";
import { MemoryFiles } from "../../core/memory-files.js";
import {
  AssistantStorage,
  type DraftRecord,
  type StyleProposalRecord,
} from "../../core/storage.js";
import { ArchiveService, type FeedTagGroupOverview } from "../archive/service.js";
import { collectPersonalDayEvidence } from "../daily-digest/personal-recap.js";
import { InboxService } from "../inbox/service.js";
import { StyleReviewService } from "../style-review/service.js";

export type SmokeStepStatus = "PASS" | "WARN" | "FAIL";

export interface SmokeStepResult {
  name: string;
  status: SmokeStepStatus;
  elapsedMs: number;
  detail: string;
}

export interface SmokeTestOptions {
  /** Target date (YYYY-MM-DD) for personal recap evidence check (defaults to today) */
  dateLabel?: string;
  /** Max Feed-Tag groups to sync into isolated temp SQLite (default 2, 0 to skip) */
  maxChats?: number;
  /** Push labeled [Smoke Test] Card 2.0 messages to the authenticated owner's Bot DM (default true in plugin) */
  sendCards?: boolean;
  /** Probe L1 stateless structured JSON generation when CognitiveRuntime is attached (default true) */
  checkCognition?: boolean;
  /** Inspect live CardActionRouter & BotMessageRouter status (default true in plugin) */
  checkLiveRouters?: boolean;
  /** Keep isolated temp workspace directory after run (default false) */
  keepTmp?: boolean;
  /** Optional hook called as each step finishes (used by CLI script for real-time output) */
  onStep?: (step: SmokeStepResult) => void;
}

export interface SmokeTestReport {
  ok: boolean;
  tmpHome: string;
  keptTmp: boolean;
  passed: number;
  warned: number;
  failed: number;
  steps: SmokeStepResult[];
  smokeDraftId: string | null;
  smokeProposalId: string | null;
  liveCallbacksReady: boolean;
}

export interface SmokeRuntimeHooks {
  getCognition?: () => CognitiveRuntime | null;
  isLeader?: () => boolean;
  isCardRouterRunning?: () => boolean;
  getBotRouterStatus?: () => {
    running: boolean;
    unavailableReason: string | null;
    reconnectAttempt: number;
  };
  getTimezone?: () => string;
}

const SMOKE_DRAFT_PREFIX = "drf_smoke_";
const SMOKE_PROPOSAL_PREFIX = "stp_smoke_";
const MAX_CACHED_SMOKE_CARDS = 20;

const L1SmokeProbeSchema = z.object({
  ok: z.boolean(),
});

function createTempSmokeDir(): string {
  const preferredBase = "/tmp/opencode";
  const baseDir = fs.existsSync(preferredBase) ? preferredBase : os.tmpdir();
  return fs.mkdtempSync(path.join(baseDir, "feishu-smoke-"));
}

function assertValidCard20(label: string, card: Record<string, unknown>): void {
  const errors = validateFeishuCard20(card);
  if (errors.length > 0) {
    throw new Error(`${label} failed Card 2.0 validation: ${errors.join("; ")}`);
  }
}

export function makeSmokeDraftRecord(overrides?: Partial<DraftRecord>): DraftRecord {
  const now = new Date().toISOString();
  return {
    draftId: `${SMOKE_DRAFT_PREFIX}${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    messageId: "om_smoke_orig",
    chatId: "oc_smoke_chat",
    chatType: "p2p",
    chatName: "Smoke Test",
    senderId: "ou_smoke_sender",
    senderName: "Smoke Harness",
    originalContent: `[Smoke Test ${now}] 这是一条端到端冒烟演练草稿，点击按钮仅验证实时长连接回调，绝不会向任何外部会话发消息。`,
    messageAppLink: "",
    analysis: "端到端冒烟自检：验证 Card 2.0 结构、飞书渲染、按钮回调与原地刷新。",
    suggestedTasks: ["验证卡片渲染与 Dry-Run 按钮回调"],
    replyText: "[Smoke Test Dry-Run] 收到，这是一条演练草稿（点击不会真实外发）。",
    initialReplyText: "[Smoke Test Dry-Run] 收到，这是一条演练草稿（点击不会真实外发）。",
    userEdited: false,
    rejectReason: "",
    replyInThread: false,
    status: "pending",
    notifiedViaBot: false,
    botNotifyMessageId: null,
    sentMessageId: null,
    analysisSessionId: "ses_smoke",
    isExternal: false,
    createdAt: now,
    updatedAt: now,
    sentAt: null,
    ...overrides,
  };
}

function makeSmokeStyleFixture(): {
  proposal: StyleProposalRecord;
  changes: StyleProposalCardChange[];
} {
  const now = new Date().toISOString();
  const changes: StyleProposalCardChange[] = [
    {
      id: "chg_smoke_1",
      type: "reply_rule_add",
      value: "端到端冒烟演练规则（Dry-Run，不会写入真实 STYLE.md）",
      description: "用于验证风格提案卡片勾选与实时回调刷新",
      evidence: `Smoke run at ${now}`,
    },
  ];
  const proposal: StyleProposalRecord = {
    proposalId: `${SMOKE_PROPOSAL_PREFIX}${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    status: "pending",
    summary: "[Smoke Test] 风格卡片表单交互演练",
    changesJson: JSON.stringify(changes),
    statsJson: "{}",
    botNotifyMessageId: null,
    createdAt: now,
    updatedAt: now,
    resolvedAt: null,
  };
  return { proposal, changes };
}

function extractSmokeId(event: CardCallbackEvent, prefix: string, valueKey: string): string | null {
  const explicit = typeof event.actionValue[valueKey] === "string" ? event.actionValue[valueKey] : "";
  if (explicit.startsWith(prefix)) return explicit;
  if (event.actionName.includes("__")) {
    const suffix = event.actionName.split("__", 2)[1] ?? "";
    if (suffix.startsWith(prefix)) return suffix;
  }
  return null;
}

export function formatSmokeReportText(report: SmokeTestReport): string {
  const lines: string[] = [
    `【飞书助理端到端冒烟报告】${report.ok ? "✅ 全部通过" : "❌ 存在失败项"}`,
    `汇总：共 ${report.steps.length} 项（PASS=${report.passed} / WARN=${report.warned} / FAIL=${report.failed}）`,
    "",
  ];
  for (const step of report.steps) {
    const icon = step.status === "PASS" ? "✅" : step.status === "WARN" ? "⚠️" : "❌";
    lines.push(`${icon} ${step.name} (${step.elapsedMs}ms)：${step.detail}`);
  }
  if (report.smokeDraftId || report.smokeProposalId) {
    lines.push(
      "",
      report.liveCallbacksReady
        ? "💡 已向你的机器人私聊推送 3 张 `[Smoke Test]` 演练卡片：现在可直接点击草稿卡/风格卡按钮测试实时回调与原地刷新（严格 Dry-Run，绝不对外发消息，也不修改真实 STYLE.md）。"
        : "⚠️ 已推送 3 张 `[Smoke Test]` 演练卡片，但当前卡片长连接未运行（Follower 或未就绪），点击按钮可能暂不触发回调。",
    );
  }
  return lines.join("\n");
}

/**
 * Isolated end-to-end smoke test service shared by:
 * - Bot DM (`冒烟` / `smoke`)
 * - OpenCode slash command (`/feishu-smoke`) & tool (`feishu.run_smoke`)
 * - CLI script (`scripts/smoke-e2e.mjs`)
 *
 * Safety invariants:
 * - All read/sync/Markdown checks execute inside an ephemeral temp directory.
 * - Smoke cards (`drf_smoke_*`, `stp_smoke_*`) are sent ONLY to the owner's own Bot DM.
 * - Smoke card callbacks are intercepted in strict Dry-Run mode BEFORE reaching `replyAsUser` or `STYLE.md`.
 */
export class SmokeTestService {
  private readonly lark: LarkCliClient;
  private readonly logger: Logger;
  private hooks: SmokeRuntimeHooks;
  private readonly smokeDrafts = new Map<string, DraftRecord>();
  private readonly smokeProposals = new Map<
    string,
    { proposal: StyleProposalRecord; changes: StyleProposalCardChange[] }
  >();

  constructor(
    lark: LarkCliClient,
    opts?: { logger?: Logger; hooks?: SmokeRuntimeHooks },
  ) {
    this.lark = lark;
    this.logger = opts?.logger ?? createLogger("smoke");
    this.hooks = opts?.hooks ?? {};
  }

  attachHooks(hooks: SmokeRuntimeHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  /**
   * Register strict Dry-Run interceptor on CardActionRouter so clicking buttons on any
   * `drf_smoke_*` or `stp_smoke_*` card tests real live WebSocket delivery & UI card update
   * while physically preventing `replyAsUser` or real `STYLE.md` writes.
   */
  registerCardInterceptor(cardRouter: CardActionRouter): void {
    cardRouter.registerInterceptor((actionKey, event) =>
      this.handlePotentialSmokeCard(actionKey, event),
    );
  }

  handlePotentialSmokeCard(
    actionKey: string,
    event: CardCallbackEvent,
  ): CardActionResult | null {
    const smokeDraftId = extractSmokeId(event, SMOKE_DRAFT_PREFIX, "draft_id");
    if (smokeDraftId) {
      const cached = this.smokeDrafts.get(smokeDraftId);
      const isReject = actionKey.includes("reject");
      const editedText = String(event.formValue.reply_text ?? "").trim();
      const base = cached ?? makeSmokeDraftRecord({ draftId: smokeDraftId });
      const resolved: DraftRecord = {
        ...base,
        status: "rejected",
        replyText: editedText || base.replyText,
        updatedAt: new Date().toISOString(),
      };
      this.logger.info("Handled smoke draft callback in Dry-Run mode", {
        smokeDraftId,
        actionKey,
      });
      return {
        ok: true,
        action: `smoke:${actionKey}:dry-run`,
        updatedCard: buildResolvedDraftCard(
          resolved,
          isReject
            ? "✅ 冒烟丢弃回调已通过实时长连接收到（Dry-Run 模式，未改动真实数据）。"
            : "✅ 冒烟发送回调已通过实时长连接收到（Dry-Run 拦截，绝未向任何外部会话发送）。",
        ),
        meta: { smoke: true, dryRun: true, draftId: smokeDraftId },
      };
    }

    const smokeProposalId = extractSmokeId(event, SMOKE_PROPOSAL_PREFIX, "proposal_id");
    if (smokeProposalId) {
      const cached = this.smokeProposals.get(smokeProposalId);
      const fallback = makeSmokeStyleFixture();
      const proposal = cached?.proposal ?? { ...fallback.proposal, proposalId: smokeProposalId };
      const changes = cached?.changes ?? fallback.changes;
      const isReject = actionKey.includes("reject");
      const checkedIds = isReject
        ? []
        : Object.entries(event.formValue)
            .filter(([, val]) => val === true || val === "true")
            .map(([key]) => key);
      const resolvedProposal: StyleProposalRecord = {
        ...proposal,
        status: checkedIds.length > 0 ? "applied" : "rejected",
        resolvedAt: new Date().toISOString(),
      };
      this.logger.info("Handled smoke style callback in Dry-Run mode", {
        smokeProposalId,
        actionKey,
        checkedCount: checkedIds.length,
      });
      return {
        ok: true,
        action: `smoke:${actionKey}:dry-run`,
        updatedCard: buildResolvedStyleProposalCard(resolvedProposal, {
          changes,
          appliedIds: checkedIds,
          note: "✅ 冒烟风格回调已通过实时长连接收到（Dry-Run 拦截，未修改真实 STYLE.md）。",
        }),
        meta: { smoke: true, dryRun: true, proposalId: smokeProposalId },
      };
    }

    return null;
  }

  private rememberSmokeDraft(draft: DraftRecord): void {
    this.smokeDrafts.set(draft.draftId, draft);
    if (this.smokeDrafts.size > MAX_CACHED_SMOKE_CARDS) {
      const oldest = this.smokeDrafts.keys().next().value;
      if (oldest) this.smokeDrafts.delete(oldest);
    }
  }

  private rememberSmokeProposal(
    proposal: StyleProposalRecord,
    changes: StyleProposalCardChange[],
  ): void {
    this.smokeProposals.set(proposal.proposalId, { proposal, changes });
    if (this.smokeProposals.size > MAX_CACHED_SMOKE_CARDS) {
      const oldest = this.smokeProposals.keys().next().value;
      if (oldest) this.smokeProposals.delete(oldest);
    }
  }

  async run(opts?: SmokeTestOptions): Promise<SmokeTestReport> {
    const tmpHome = createTempSmokeDir();
    const maxChats = opts?.maxChats ?? 2;
    const sendCards = opts?.sendCards ?? true;
    const checkCognition = opts?.checkCognition ?? true;
    const checkLiveRouters = opts?.checkLiveRouters ?? true;
    const keepTmp = opts?.keepTmp ?? false;
    const steps: SmokeStepResult[] = [];
    let smokeDraftId: string | null = null;
    let smokeProposalId: string | null = null;
    let liveCallbacksReady = false;
    let storage: AssistantStorage | null = null;

    const runStep = async <T>(
      name: string,
      fn: () => Promise<{ status?: SmokeStepStatus; detail: string; value?: T }>,
    ): Promise<T | undefined> => {
      const t0 = Date.now();
      try {
        const out = await fn();
        const step: SmokeStepResult = {
          name,
          status: out.status ?? "PASS",
          elapsedMs: Date.now() - t0,
          detail: out.detail,
        };
        steps.push(step);
        opts?.onStep?.(step);
        return out.value;
      } catch (err) {
        const step: SmokeStepResult = {
          name,
          status: "FAIL",
          elapsedMs: Date.now() - t0,
          detail: err instanceof Error ? err.message : String(err),
        };
        steps.push(step);
        opts?.onStep?.(step);
        return undefined;
      }
    };

    try {
      const tmpConfigStore = new ConfigStore(tmpHome);
      const timezone = this.hooks.getTimezone?.() || "Asia/Shanghai";
      tmpConfigStore.update((cfg) => {
        cfg.timezone = timezone;
        cfg.modules.archive.enabled = true;
        cfg.modules.inbox.enabled = true;
      });
      const tmpMemoryFiles = new MemoryFiles(tmpConfigStore.paths);
      storage = new AssistantStorage(tmpConfigStore.paths.dbPath);
      const tmpArchive = new ArchiveService(storage, this.lark, tmpConfigStore, {
        logger: this.logger.child("archive"),
      });
      const tmpInbox = new InboxService(storage, this.lark, tmpConfigStore, {
        logger: this.logger.child("inbox"),
        memoryFiles: tmpMemoryFiles,
      });
      const tmpStyle = new StyleReviewService(storage, this.lark, tmpConfigStore, {
        logger: this.logger.child("style"),
        memoryFiles: tmpMemoryFiles,
      });

      // Step 1: lark-cli auth & identity
      const identity = await runStep<SelfIdentity>("1. lark-cli 认证与身份", async () => {
        const id = await this.lark.getSelfIdentity({ refresh: true });
        if (!id.openId) {
          throw new Error("openId 为空，请先执行 `lark-cli auth login`");
        }
        return {
          status: id.botAvailable ? "PASS" : "WARN",
          detail: `user=${id.userName || "authenticated"} openId=${id.openId.slice(0, 8)}... bot=${id.botAvailable}`,
          value: id,
        };
      });

      if (identity) {
        // Step 2: Feed Tags discovery
        const discoveredTags =
          (await runStep<FeedTagGroupOverview[]>("2. 飞书会话标签发现", async () => {
            const tags = await tmpArchive.listFeedTagGroups();
            const totalChats = tags.reduce((sum, t) => sum + t.chats.length, 0);
            return {
              status: tags.length > 0 ? "PASS" : "WARN",
              detail: `tags=${tags.length}, chats=${totalChats}`,
              value: tags,
            };
          })) ?? [];

        // Step 3: Bounded group archive sync & FTS5 search
        await runStep("3. 抽样群归档同步与 FTS5 检索", async () => {
          if (maxChats <= 0) {
            return { status: "WARN", detail: "已跳过 (maxChats=0)" };
          }
          const uniqueChatIds = Array.from(
            new Set(discoveredTags.flatMap((t) => t.chats.map((c) => c.chatId))),
          );
          if (uniqueChatIds.length === 0) {
            return { status: "WARN", detail: "当前标签下暂无可同步群聊" };
          }
          tmpConfigStore.update((cfg) => {
            cfg.modules.archive.excludeChatIds = uniqueChatIds.slice(maxChats);
          });
          const syncRes = await tmpArchive.syncWatchedChats({
            maxPagesPerChat: 1,
            pruneExpired: false,
          });
          const sampleHits = tmpArchive.searchProjectChat({ limit: 5 });
          const keyword =
            sampleHits[0]?.content
              ?.replace(/[^\p{L}\p{N}]+/gu, " ")
              .trim()
              .split(/\s+/)
              .find((tok) => tok.length >= 2) ?? "";
          const ftsHits = keyword
            ? tmpArchive.searchProjectChat({ query: keyword, limit: 5 })
            : [];
          return {
            status: syncRes.errors.length === 0 ? "PASS" : "WARN",
            detail: `syncedChats=${syncRes.syncedChats}, inserted=${syncRes.totalInserted}, ftsHits=${ftsHits.length}, errors=${syncRes.errors.length}`,
          };
        });

        // Step 4: Read-only inbox poll
        await runStep("4. 收件箱只读巡检", async () => {
          const poll = await tmpInbox.pollInbox({
            advanceCursor: false,
            markSkipped: false,
            maxMessages: 5,
          });
          return {
            status: "PASS",
            detail: `direct=${poll.directMessages.length}, atAll=${poll.atAllMessages.length}, deferred=${poll.deferredCount}`,
          };
        });

        // Step 5: Personal daily recap evidence collection
        await runStep("5. 个人每日回顾证据采集", async () => {
          const evidence = await collectPersonalDayEvidence(this.lark, {
            dateLabel: opts?.dateLabel || undefined,
            timezone,
          });
          return {
            status: evidence.warnings.length === 0 ? "PASS" : "WARN",
            detail: `date=${evidence.dateLabel}, sent=${evidence.sentMessages.length}, contexts=${evidence.conversationContexts.length}, meetings=${evidence.meetings.length}, warnings=${evidence.warnings.length}`,
          };
        });

        // Step 6: Style samples + Markdown memory + all 7 Card 2.0 template validations
        await runStep("6. 风格样本、Markdown 读写与 7 类 Card 2.0 校验", async () => {
          const samples = await tmpStyle.collectStyleSamples({
            days: 7,
            pageLimit: 1,
            includeSamples: true,
          });
          const profile = tmpMemoryFiles.loadStyleProfile();
          tmpMemoryFiles.saveStyleProfile(profile);
          const dailyRes = tmpMemoryFiles.upsertDailyRecap({
            dateLabel: opts?.dateLabel || new Date().toISOString().slice(0, 10),
            items: [{ topic: "冒烟校验", detail: "校验本地 Markdown 归档写入" }],
          });

          const checkDraft = makeSmokeDraftRecord({ analysis: "A".repeat(4000) });
          assertValidCard20("PendingApprovalCard", buildPendingApprovalCard(checkDraft));
          assertValidCard20(
            "ResolvedDraftCard",
            buildResolvedDraftCard({
              ...checkDraft,
              status: "sent",
              sentAt: new Date().toISOString(),
            }),
          );
          assertValidCard20(
            "AtAllNoticeCard",
            buildAtAllNoticeCard({
              chatName: "Smoke Group",
              senderName: "Owner",
              createTime: new Date().toISOString(),
              content: "@所有人 冒烟校验",
            }),
          );
          assertValidCard20(
            "ProjectEveningBriefCard",
            buildProjectEveningBriefCard({
              dateLabel: "2026-12-28",
              projectUpdates: [
                { project: "SMOKE", items: [{ text: "校验通过", highlighted: true }] },
              ],
            }),
          );
          assertValidCard20(
            "PersonalRecapCard",
            buildPersonalRecapCard({
              dateLabel: "2026-12-28",
              items: [{ topic: "冒烟校验", detail: "校验卡片结构" }],
            }),
          );
          const styleFixture = makeSmokeStyleFixture();
          assertValidCard20(
            "StyleProposalCard",
            buildStyleProposalCard(styleFixture.proposal, [
              { ...styleFixture.changes[0]!, evidence: "E".repeat(2000) },
            ]),
          );
          assertValidCard20(
            "ResolvedStyleProposalCard",
            buildResolvedStyleProposalCard(
              { ...styleFixture.proposal, status: "applied" },
              { changes: styleFixture.changes, appliedIds: ["chg_smoke_1"] },
            ),
          );

          return {
            status: "PASS",
            detail: `effective=${samples.stats.effectiveMessages}, feedback=${samples.stats.draftEdits + samples.stats.draftRejects}, daily=${dailyRes.action}, cardsValidated=7`,
          };
        });

        // Optional Step 6b: L1 stateless cognition probe (when running inside OpenCode)
        if (checkCognition && this.hooks.getCognition) {
          await runStep("7. OpenCode L1 无状态模型探针", async () => {
            const cognition = this.hooks.getCognition?.() ?? null;
            if (!cognition || !cognition.hasStatelessGeneration()) {
              return { status: "WARN", detail: "L1 无状态引擎未就绪" };
            }
            const probe = await cognition.generateStructured({
              prompt: 'Health check. Return JSON: {"ok": true}',
              schema: L1SmokeProbeSchema,
              repairOnFailure: false,
            });
            if (!probe.ok) {
              throw new Error("L1 probe returned ok=false");
            }
            return { status: "PASS", detail: "L1 结构化生成正常" };
          });
        }

        // Step 7: Push owner-only smoke Card 2.0 messages (Draft + Recap + Style)
        if (sendCards) {
          await runStep("8. 推送本人 Bot 演练卡（草稿 + 晚报 + 风格）", async () => {
            if (!identity.botAvailable) {
              return { status: "WARN", detail: "机器人身份不可用，跳过推卡" };
            }
            const stamp = new Date().toISOString();
            const draft = makeSmokeDraftRecord();
            const draftCard = buildPendingApprovalCard(draft);
            assertValidCard20("SmokeDraftCard", draftCard);
            const sentDraft = await this.lark.sendCardAsBot({
              userId: identity.openId,
              card: draftCard,
              notifyOnError: false,
            });
            this.rememberSmokeDraft(draft);
            smokeDraftId = draft.draftId;

            const recapCard = buildPersonalRecapCard({
              dateLabel: opts?.dateLabel || new Date().toISOString().slice(0, 10),
              items: [
                {
                  topic: "端到端冒烟自检",
                  detail: `[Smoke Test ${stamp}] 完成 opencode-feishu-assistant 自检，仅向本人 Bot 推卡，绝无任何外部发送`,
                },
              ],
            });
            assertValidCard20("SmokeRecapCard", recapCard);
            const sentRecap = await this.lark.sendCardAsBot({
              userId: identity.openId,
              card: recapCard,
              notifyOnError: false,
            });

            const styleFixture = makeSmokeStyleFixture();
            const styleCard = buildStyleProposalCard(styleFixture.proposal, styleFixture.changes);
            assertValidCard20("SmokeStyleCard", styleCard);
            const sentStyle = await this.lark.sendCardAsBot({
              userId: identity.openId,
              card: styleCard,
              notifyOnError: false,
            });
            this.rememberSmokeProposal(styleFixture.proposal, styleFixture.changes);
            smokeProposalId = styleFixture.proposal.proposalId;

            return {
              status: "PASS",
              detail: `draft=${String(sentDraft.message_id ?? "ok")}, recap=${String(sentRecap.message_id ?? "ok")}, style=${String(sentStyle.message_id ?? "ok")}`,
            };
          });
        }

        // Step 8: Live event routers health check (zero competing WebSocket subprocess!)
        if (
          checkLiveRouters &&
          (this.hooks.isCardRouterRunning || this.hooks.getBotRouterStatus)
        ) {
          await runStep("9. 在线双向长连接与 Dry-Run 回调就绪检查", async () => {
            const leader = this.hooks.isLeader?.() ?? false;
            const cardRunning = this.hooks.isCardRouterRunning?.() ?? false;
            const botStatus = this.hooks.getBotRouterStatus?.() ?? {
              running: false,
              unavailableReason: null,
              reconnectAttempt: 0,
            };
            liveCallbacksReady = cardRunning;
            const healthy = leader && cardRunning && botStatus.running;
            return {
              status: healthy ? "PASS" : "WARN",
              detail: `leader=${leader}, cardListener=${cardRunning ? "在线" : "离线"}, botListener=${botStatus.running ? "在线" : botStatus.unavailableReason ?? "离线"}`,
            };
          });
        }
      }
    } finally {
      try {
        storage?.close();
      } catch {
        // ignore
      }
      if (!keepTmp) {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    }

    const failed = steps.filter((s) => s.status === "FAIL").length;
    const warned = steps.filter((s) => s.status === "WARN").length;
    const passed = steps.length - failed - warned;
    return {
      ok: failed === 0,
      tmpHome,
      keptTmp: keepTmp,
      passed,
      warned,
      failed,
      steps,
      smokeDraftId,
      smokeProposalId,
      liveCallbacksReady,
    };
  }
}
