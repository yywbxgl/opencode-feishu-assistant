#!/usr/bin/env node
/**
 * Real-environment end-to-end smoke test for `opencode-feishu-assistant`.
 *
 * Safety invariants:
 * - Runs completely inside an isolated temporary directory (never touches ~/.config/opencode-feishu-assistant).
 * - Read-only by default (only checks lark-cli auth, Feed Tags, local archive/FTS5, inbox poll, personal recap & style sample collection).
 * - `--send-cards` ONLY sends clearly labeled smoke-test Card 2.0 messages to the authenticated owner's own Bot DM.
 * - `--listen-events` listens on real WebSocket streams (`card.action.trigger` & `im.message.receive_v1`) in DRY-RUN mode:
 *   clicking "Send" on the smoke card NEVER sends any external message (`replyAsUser` is never called).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const distEntry = path.join(repoRoot, "dist", "index.js");

function printHelp() {
  console.log(`
opencode-feishu-assistant — Real-Environment E2E Smoke Script

Usage:
  npm run build && npm run smoke -- [options]

Options:
  --profile <name>           Optional lark-cli profile name
  --cli-path <path>          Optional explicit path to lark-cli binary
  --date <YYYY-MM-DD>        Target date for personal recap collection (default: today)
  --max-chats <n>            Max Feed-Tag groups to sync into temp SQLite (default: 2, 0 to skip)
  --send-cards               Push labeled smoke-test Card 2.0 messages to YOUR OWN Bot DM
  --listen-events [seconds]  Listen to real card.action.trigger & im.message.receive_v1 streams (default: 30s)
  --keep-tmp                 Keep isolated temporary SQLite/Markdown directory after run
  -h, --help                 Show this help message

Examples:
  npm run smoke
  npm run smoke -- --max-chats 1 --date 2026-12-28
  npm run smoke -- --send-cards --listen-events 45
`.trim());
}

function parseArgs(argv) {
  const opts = {
    profile: "",
    cliPath: "",
    dateLabel: "",
    maxChats: 2,
    sendCards: false,
    listenEventsSeconds: 0,
    keepTmp: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--profile" && argv[i + 1]) {
      opts.profile = argv[++i];
    } else if (arg === "--cli-path" && argv[i + 1]) {
      opts.cliPath = argv[++i];
    } else if (arg === "--date" && argv[i + 1]) {
      opts.dateLabel = argv[++i];
    } else if (arg === "--max-chats" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed >= 0) opts.maxChats = parsed;
    } else if (arg === "--send-cards") {
      opts.sendCards = true;
    } else if (arg === "--listen-events") {
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        opts.listenEventsSeconds = Math.max(5, Number.parseInt(next, 10));
        i += 1;
      } else {
        opts.listenEventsSeconds = 30;
      }
    } else if (arg === "--keep-tmp") {
      opts.keepTmp = true;
    } else {
      console.error(`Unknown argument: ${arg}`);
      printHelp();
      process.exit(2);
    }
  }
  return opts;
}

function createTempSmokeDir() {
  const preferredBase = "/tmp/opencode";
  const baseDir = fs.existsSync(preferredBase) ? preferredBase : os.tmpdir();
  return fs.mkdtempSync(path.join(baseDir, "feishu-smoke-"));
}

function formatMs(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`;
}

async function runStep(results, name, fn) {
  const started = Date.now();
  process.stdout.write(`\n▶ ${name} ... `);
  try {
    const out = await fn();
    const elapsed = Date.now() - started;
    const status = out?.status ?? "PASS";
    const detail = out?.detail ?? "ok";
    results.push({ name, status, elapsed, detail });
    const badge = status === "PASS" ? "✅ PASS" : status === "WARN" ? "⚠️ WARN" : "❌ FAIL";
    console.log(`${badge} (${formatMs(elapsed)}) — ${detail}`);
    return out;
  } catch (err) {
    const elapsed = Date.now() - started;
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, status: "FAIL", elapsed, detail: message });
    console.log(`❌ FAIL (${formatMs(elapsed)}) — ${message}`);
    return null;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (!fs.existsSync(distEntry)) {
    console.error('Build output not found at dist/index.js. Please run "npm run build" first.');
    process.exit(1);
  }

  const pkg = await import(pathToFileURL(distEntry).href);
  const {
    ArchiveService,
    AssistantStorage,
    BotMessageRouter,
    buildAtAllNoticeCard,
    buildPendingApprovalCard,
    buildPersonalRecapCard,
    buildProjectEveningBriefCard,
    buildResolvedDraftCard,
    buildResolvedStyleProposalCard,
    buildStyleProposalCard,
    CardActionRouter,
    collectPersonalDayEvidence,
    ConfigStore,
    InboxService,
    LarkCliClient,
    MemoryFiles,
    StyleReviewService,
    validateFeishuCard20,
  } = pkg;

  function assertValidCard20(label, card) {
    const errors = validateFeishuCard20(card);
    if (errors.length > 0) {
      throw new Error(`${label} failed Card 2.0 validation: ${errors.join("; ")}`);
    }
  }

  function makeSmokeDraftRecord(overrides = {}) {
    const now = new Date().toISOString();
    return {
      draftId: `drf_smoke_${Date.now().toString(36)}`,
      messageId: "om_smoke_orig",
      chatId: "oc_smoke_chat",
      chatType: "p2p",
      chatName: "Smoke Test",
      senderId: "ou_smoke_sender",
      senderName: "Smoke Harness",
      originalContent: `[Smoke Test ${now}] 这是一条端到端冒烟测试草稿，点击按钮仅用于验证回调，不会向任何外部会话发消息。`,
      messageAppLink: "",
      analysis: "本地冒烟测试：校验 Card 2.0 结构验证、飞书渲染及回调交互。",
      suggestedTasks: ["验证卡片渲染与按钮交互"],
      replyText: "[Smoke Test Dry-Run] 收到，这是一条演练草稿。",
      initialReplyText: "[Smoke Test Dry-Run] 收到，这是一条演练草稿。",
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

  const tmpHome = createTempSmokeDir();
  const results = [];
  let storage = null;
  let cardRouter = null;
  let botRouter = null;

  console.log("================================================================");
  console.log(" opencode-feishu-assistant — Real-Environment E2E Smoke Test");
  console.log("================================================================");
  console.log(`Isolated temp home : ${tmpHome}`);
  console.log(`Mode               : ${opts.sendCards ? "READ + OWNER-ONLY TEST CARDS" : "READ-ONLY"}`);
  if (opts.listenEventsSeconds > 0) {
    console.log(`Event stream check : ENABLED (${opts.listenEventsSeconds}s dry-run)`);
  }

  try {
    const configStore = new ConfigStore(tmpHome);
    configStore.update((cfg) => {
      if (opts.profile) cfg.lark.defaultProfile = opts.profile;
      if (opts.cliPath) cfg.lark.cliPath = opts.cliPath;
      cfg.modules.archive.enabled = true;
      cfg.modules.inbox.enabled = true;
    });
    const config = configStore.load();
    const memoryFiles = new MemoryFiles(configStore.paths);
    storage = new AssistantStorage(configStore.paths.dbPath);
    const lark = new LarkCliClient(config.lark);
    const archive = new ArchiveService(storage, lark, configStore);
    const inbox = new InboxService(storage, lark, configStore, { memoryFiles });
    const styleReview = new StyleReviewService(storage, lark, configStore, { memoryFiles });

    // 1. Auth & Identity
    let identity = null;
    await runStep(results, "1. lark-cli auth & identity", async () => {
      identity = await lark.getSelfIdentity({ refresh: true });
      if (!identity.openId) {
        throw new Error("openId is empty — please run `lark-cli auth login` first");
      }
      const status = identity.botAvailable ? "PASS" : "WARN";
      return {
        status,
        detail: `user=${identity.userName || "authenticated"} openId=${identity.openId.slice(0, 8)}... botAvailable=${identity.botAvailable}`,
      };
    });

    if (!identity) {
      throw new Error("Cannot proceed without valid lark-cli authentication.");
    }

    // 2. Feed Tags Discovery
    let discoveredTags = [];
    await runStep(results, "2. Feed Tags & project group discovery", async () => {
      discoveredTags = await archive.listFeedTagGroups();
      const totalChats = discoveredTags.reduce((sum, t) => sum + t.chats.length, 0);
      return {
        status: discoveredTags.length > 0 ? "PASS" : "WARN",
        detail: `tags=${discoveredTags.length}, chats=${totalChats}`,
      };
    });

    // 3. Local Archive Sync + FTS5 Search (bounded to opts.maxChats)
    await runStep(results, "3. Bounded group archive sync & SQLite FTS5 search", async () => {
      if (opts.maxChats === 0) {
        return { status: "WARN", detail: "skipped (--max-chats 0)" };
      }
      const allChatIds = discoveredTags.flatMap((t) => t.chats.map((c) => c.chatId));
      const uniqueChatIds = Array.from(new Set(allChatIds));
      if (uniqueChatIds.length === 0) {
        return { status: "WARN", detail: "no tagged groups available to sync" };
      }
      const excludeChatIds = uniqueChatIds.slice(opts.maxChats);
      configStore.update((cfg) => {
        cfg.modules.archive.excludeChatIds = excludeChatIds;
      });
      const syncRes = await archive.syncWatchedChats({ maxPagesPerChat: 1, pruneExpired: false });
      const sampleHits = archive.searchProjectChat({ limit: 5 });
      const keyword =
        sampleHits[0]?.content
          ?.replace(/[^\p{L}\p{N}]+/gu, " ")
          .trim()
          .split(/\s+/)
          .find((tok) => tok.length >= 2) ?? "";
      const ftsHits = keyword ? archive.searchProjectChat({ query: keyword, limit: 5 }) : [];
      return {
        status: syncRes.errors.length === 0 ? "PASS" : "WARN",
        detail: `syncedChats=${syncRes.syncedChats}, inserted=${syncRes.totalInserted}, ftsProbeHits=${ftsHits.length}, errors=${syncRes.errors.length}`,
      };
    });

    // 4. Read-only Inbox Poll (advanceCursor=false, markSkipped=false)
    await runStep(results, "4. Inbox read-only poll (advanceCursor=false)", async () => {
      const poll = await inbox.pollInbox({
        advanceCursor: false,
        markSkipped: false,
        maxMessages: 5,
      });
      return {
        status: "PASS",
        detail: `direct=${poll.directMessages.length}, atAll=${poll.atAllMessages.length}, deferred=${poll.deferredCount}, skipped=${JSON.stringify(poll.skippedCounts)}`,
      };
    });

    // 5. Personal Day Evidence Collection
    await runStep(results, "5. Personal daily recap evidence collection", async () => {
      const evidence = await collectPersonalDayEvidence(lark, {
        dateLabel: opts.dateLabel || undefined,
        timezone: config.timezone,
      });
      return {
        status: evidence.warnings.length === 0 ? "PASS" : "WARN",
        detail: `date=${evidence.dateLabel}, sentMessages=${evidence.sentMessages.length}, contexts=${evidence.conversationContexts.length}, attendedMeetings=${evidence.meetings.length}, warnings=${evidence.warnings.length}`,
      };
    });

    // 6. Style Sample Collection & Local Memory / Card 2.0 Schema Self-Check
    await runStep(results, "6. Weekly style samples, Markdown memory & Card 2.0 schema check", async () => {
      const samples = await styleReview.collectStyleSamples({
        days: 7,
        pageLimit: 1,
        includeSamples: true,
      });

      // Verify STYLE.md & daily Markdown round-trip inside isolated temp workspace
      const styleProfile = memoryFiles.loadStyleProfile();
      memoryFiles.saveStyleProfile(styleProfile);
      const dailyTest = memoryFiles.upsertDailyRecap({
        dateLabel: opts.dateLabel || new Date().toISOString().slice(0, 10),
        items: [{ topic: "Smoke Check", detail: "校验本地 Markdown 归档写入" }],
      });

      // Validate all built-in Card 2.0 templates locally (including oversized field truncation)
      const checkDraft = makeSmokeDraftRecord({ analysis: "A".repeat(4000) });
      assertValidCard20("PendingApprovalCard", buildPendingApprovalCard(checkDraft));
      assertValidCard20(
        "ResolvedDraftCard",
        buildResolvedDraftCard({ ...checkDraft, status: "sent", sentAt: new Date().toISOString() }),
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
          projectUpdates: [{ project: "SMOKE", items: [{ text: "校验通过", highlighted: true }] }],
        }),
      );
      assertValidCard20(
        "PersonalRecapCard",
        buildPersonalRecapCard({
          dateLabel: "2026-12-28",
          items: [{ topic: "卡片校验", detail: "校验卡片结构" }],
        }),
      );
      const checkProposal = {
        proposalId: "stp_smoke_check",
        status: "pending",
        summary: "冒烟风格提案校验",
        changesJson: "[]",
        statsJson: "{}",
        botNotifyMessageId: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        resolvedAt: null,
      };
      const checkChanges = [
        {
          id: "chg_1",
          type: "glossary_upsert",
          key: "SMOKE",
          value: "端到端冒烟验证",
          description: "验证表单 checker 与证据面板",
          evidence: "E".repeat(2000),
        },
      ];
      assertValidCard20("StyleProposalCard", buildStyleProposalCard(checkProposal, checkChanges));
      assertValidCard20(
        "ResolvedStyleProposalCard",
        buildResolvedStyleProposalCard({ ...checkProposal, status: "applied" }, { changes: checkChanges, appliedIds: ["chg_1"] }),
      );

      return {
        status: "PASS",
        detail: `effectiveMessages=${samples.stats.effectiveMessages}, candidateTerms=${samples.candidateTerms?.length ?? 0}, dailyAction=${dailyTest.action}, cardsValidated=7`,
      };
    });

    // 7. Optional: Push labeled smoke-test Card 2.0 messages to OWNER's own Bot DM
    let smokeDraft = null;
    let smokeProposal = null;
    let smokeChanges = [];
    if (opts.sendCards) {
      await runStep(results, "7. Push owner-only smoke Card 2.0 (Draft + Recap + Style)", async () => {
        if (!identity.botAvailable) {
          return { status: "WARN", detail: "bot identity unavailable; skipped card push" };
        }
        const stamp = new Date().toISOString();
        smokeDraft = makeSmokeDraftRecord();
        const draftCard = buildPendingApprovalCard(smokeDraft);
        assertValidCard20("SmokeDraftCard", draftCard);
        const sentDraft = await lark.sendCardAsBot({
          userId: identity.openId,
          card: draftCard,
          notifyOnError: false,
        });

        const recapCard = buildPersonalRecapCard({
          dateLabel: opts.dateLabel || new Date().toISOString().slice(0, 10),
          items: [
            {
              topic: `Smoke Test ${stamp}`,
              detail: "完成 opencode-feishu-assistant 端到端冒烟校验，仅向本人 Bot 私聊推送演练卡片，无任何外部发送",
            },
          ],
        });
        assertValidCard20("SmokeRecapCard", recapCard);
        const sentRecap = await lark.sendCardAsBot({
          userId: identity.openId,
          card: recapCard,
          notifyOnError: false,
        });

        smokeChanges = [
          {
            id: "chg_smoke_1",
            type: "glossary_upsert",
            key: "SMOKE",
            value: "端到端冒烟演练（不会写入真实 STYLE.md）",
            description: "用于验证风格提案卡片勾选与回调刷新",
            evidence: `Smoke run at ${stamp}`,
          },
        ];
        smokeProposal = {
          proposalId: `stp_smoke_${Date.now().toString(36)}`,
          status: "pending",
          summary: "[Smoke Test] 风格卡片表单交互演练",
          changesJson: JSON.stringify(smokeChanges),
          statsJson: "{}",
          botNotifyMessageId: null,
          createdAt: stamp,
          updatedAt: stamp,
          resolvedAt: null,
        };
        const styleCard = buildStyleProposalCard(smokeProposal, smokeChanges);
        assertValidCard20("SmokeStyleCard", styleCard);
        const sentStyle = await lark.sendCardAsBot({
          userId: identity.openId,
          card: styleCard,
          notifyOnError: false,
        });

        return {
          status: "PASS",
          detail: `draftMsg=${String(sentDraft.message_id ?? "ok")}, recapMsg=${String(sentRecap.message_id ?? "ok")}, styleMsg=${String(sentStyle.message_id ?? "ok")}`,
        };
      });
    }

    // 8. Optional: Real WebSocket Event Stream Check (Dry-Run)
    if (opts.listenEventsSeconds > 0) {
      await runStep(
        results,
        `8. Real WebSocket event streams (${opts.listenEventsSeconds}s dry-run)`,
        async () => {
          if (!identity.botAvailable) {
            return { status: "WARN", detail: "bot identity unavailable; skipped event streams" };
          }
          let cardEventsReceived = 0;
          let botMessagesReceived = 0;

          cardRouter = new CardActionRouter(storage, lark, { selfOpenId: identity.openId });
          const dryRunDraftHandler = async (ev) => {
            cardEventsReceived += 1;
            const action = String(ev.actionValue.action ?? ev.actionName ?? "unknown");
            console.log(`\n   ↳ [card.action.trigger] received eventId=${ev.eventId} action=${action} (DRY-RUN, zero external send)`);
            const resolvedDraft = makeSmokeDraftRecord({
              ...(smokeDraft ?? {}),
              status: "rejected",
              replyText: String(ev.formValue.reply_text ?? smokeDraft?.replyText ?? "[Smoke Test Dry-Run]"),
            });
            return {
              ok: true,
              action: `${action}:dry-run`,
              updatedCard: buildResolvedDraftCard(
                resolvedDraft,
                `✅ 冒烟回调已收到（action=${action}，Dry-Run 拦截未外发）`,
              ),
            };
          };
          const dryRunStyleHandler = async (ev) => {
            cardEventsReceived += 1;
            const action = String(ev.actionValue.action ?? ev.actionName ?? "unknown");
            console.log(`\n   ↳ [card.action.trigger] received style callback eventId=${ev.eventId} action=${action} (DRY-RUN, no STYLE.md write)`);
            const checkedIds = Object.entries(ev.formValue)
              .filter(([, v]) => v === true || v === "true")
              .map(([k]) => k);
            const resolvedProposal = {
              ...(smokeProposal ?? {
                proposalId: "stp_smoke",
                summary: "[Smoke Test] 风格卡片表单交互演练",
                changesJson: JSON.stringify(smokeChanges),
                statsJson: "{}",
                botNotifyMessageId: null,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              }),
              status: checkedIds.length > 0 && !action.includes("reject") ? "applied" : "rejected",
              resolvedAt: new Date().toISOString(),
            };
            return {
              ok: true,
              action: `${action}:dry-run`,
              updatedCard: buildResolvedStyleProposalCard(resolvedProposal, {
                changes: smokeChanges,
                appliedIds: action.includes("reject") ? [] : checkedIds,
                note: `✅ 冒烟风格回调已收到（Dry-Run，未写入真实 STYLE.md）`,
              }),
            };
          };
          cardRouter.registerAction("draft:send", dryRunDraftHandler);
          cardRouter.registerAction("send", dryRunDraftHandler);
          cardRouter.registerAction("draft:reject", dryRunDraftHandler);
          cardRouter.registerAction("reject", dryRunDraftHandler);
          cardRouter.registerAction("style:apply", dryRunStyleHandler);
          cardRouter.registerAction("style_apply", dryRunStyleHandler);
          cardRouter.registerAction("style:reject", dryRunStyleHandler);
          cardRouter.registerAction("style_reject", dryRunStyleHandler);

          botRouter = new BotMessageRouter(storage, lark, { selfOpenId: identity.openId });
          botRouter.setHandler(async (ev) => {
            botMessagesReceived += 1;
            console.log(`\n   ↳ [im.message.receive_v1] received owner DM messageId=${ev.messageId} len=${ev.content.length}`);
            await lark.sendTextAsBot({
              userId: identity.openId,
              text: `✅ [Smoke Test] 已收到你的机器人私聊消息（共 ${ev.content.length} 字），双向长连接正常！`,
            });
            return { ok: true };
          });

          await cardRouter.start();
          await botRouter.start();

          console.log("");
          console.log(`   Listening for ${opts.listenEventsSeconds}s...`);
          if (smokeDraft) {
            console.log("   • Try clicking buttons on the smoke Draft / Style cards in Feishu (dry-run, safe).");
          }
          console.log("   • Try sending a message (e.g. 'ping') to your Feishu Bot DM.");
          console.log("   • Press Ctrl+C anytime to finish early.");

          await new Promise((resolve) => {
            const timer = setTimeout(resolve, opts.listenEventsSeconds * 1000);
            const onSigInt = () => {
              clearTimeout(timer);
              process.off("SIGINT", onSigInt);
              resolve();
            };
            process.on("SIGINT", onSigInt);
          });

          const cardRunning = cardRouter.isRunning();
          const botStatus = botRouter.getStatus();
          cardRouter.stop();
          botRouter.stop();

          const detail = `cardRunning=${cardRunning}, cardEvents=${cardEventsReceived}, botDMs=${botMessagesReceived}, botUnavailableReason=${botStatus.unavailableReason ?? "none"}`;
          return {
            status: !cardRunning || botStatus.unavailableReason ? "WARN" : "PASS",
            detail,
          };
        },
      );
    }
  } finally {
    try {
      cardRouter?.stop();
    } catch {
      // ignore
    }
    try {
      botRouter?.stop();
    } catch {
      // ignore
    }
    try {
      storage?.close();
    } catch {
      // ignore
    }
    if (!opts.keepTmp) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    } else {
      console.log(`\nKept temporary smoke workspace at: ${tmpHome}`);
    }
  }

  console.log("\n================================================================");
  console.log(" Smoke Summary");
  console.log("================================================================");
  for (const r of results) {
    console.log(` [${r.status.padEnd(4)}] ${r.name} (${formatMs(r.elapsed)}) — ${r.detail}`);
  }
  const failed = results.filter((r) => r.status === "FAIL").length;
  const warned = results.filter((r) => r.status === "WARN").length;
  console.log(`\nTotal: ${results.length} steps | PASS=${results.length - failed - warned} | WARN=${warned} | FAIL=${failed}`);

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`\nSmoke test aborted: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
