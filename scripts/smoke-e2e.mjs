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
    buildPendingApprovalCard,
    buildPersonalRecapCard,
    buildResolvedDraftCard,
    CardActionRouter,
    collectPersonalDayEvidence,
    ConfigStore,
    InboxService,
    LarkCliClient,
    MemoryFiles,
    StyleReviewService,
    validateFeishuCard20,
  } = pkg;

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
      if (opts.profile) cfg.lark.profile = opts.profile;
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
        cfg.modules.archive.initialLookbackDays = 3;
      });
      const syncRes = await archive.syncWatchedChats({ pruneExpired: false });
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

    // 4. Read-only Inbox Poll (advanceCursor: false)
    await runStep(results, "4. Inbox read-only poll (advanceCursor=false)", async () => {
      const poll = await inbox.pollInbox({ advanceCursor: false, maxMessages: 5 });
      return {
        status: "PASS",
        detail: `direct=${poll.directMessages.length}, atAll=${poll.atAllMessages.length}, deferred=${poll.deferredMessages.length}, skipped=${JSON.stringify(poll.skippedCounts)}`,
      };
    });

    // 5. Personal Day Evidence Collection
    await runStep(results, "5. Personal daily recap evidence collection", async () => {
      const evidence = await collectPersonalDayEvidence(lark, {
        dateLabel: opts.dateLabel || undefined,
        timezone: config.timezone,
      });
      return {
        status: "PASS",
        detail: `date=${evidence.dateLabel}, sentMessages=${evidence.sentMessages.length}, attendedMeetings=${evidence.meetings.length}`,
      };
    });

    // 6. Style Sample Collection
    await runStep(results, "6. Weekly style sample read-only collection", async () => {
      const samples = await styleReview.collectStyleSamples({
        days: 7,
        pageLimit: 1,
        includeSamples: false,
      });
      return {
        status: "PASS",
        detail: `effectiveMessages=${samples.stats.effectiveMessages}, candidateTerms=${samples.candidateGlossaryTerms.length}`,
      };
    });

    // 7. Optional: Push labeled smoke-test Card 2.0 messages to OWNER's own Bot DM
    let smokeDraftId = null;
    if (opts.sendCards) {
      await runStep(results, "7. Push owner-only smoke Card 2.0 (Draft + Recap)", async () => {
        if (!identity.botAvailable) {
          return { status: "WARN", detail: "bot identity unavailable; skipped card push" };
        }
        const stamp = new Date().toISOString();
        smokeDraftId = `drf_smoke_${Date.now().toString(36)}`;
        const draftCard = buildPendingApprovalCard({
          draftId: smokeDraftId,
          chatType: "p2p",
          chatName: "Smoke Test",
          senderName: "Smoke Harness",
          originalContent: `[Smoke Test ${stamp}] 这是一条端到端冒烟测试草稿，点击按钮仅用于验证回调，不会向任何外部会话发消息。`,
          analysis: "本地冒烟测试：校验 Card 2.0 结构验证、飞书渲染及回调交互。",
          replyText: "[Smoke Test Dry-Run] 收到，这是一条演练草稿。",
          isExternal: false,
        });
        validateFeishuCard20(draftCard);
        const sentDraft = await lark.sendCardAsBot({
          userId: identity.openId,
          card: draftCard,
          notifyOnError: false,
        });

        const recapCard = buildPersonalRecapCard({
          dateLabel: opts.dateLabel || new Date().toISOString().slice(0, 10),
          workItems: [`[Smoke Test ${stamp}] 完成 opencode-feishu-assistant 端到端冒烟校验`],
          communicationItems: ["仅向本人 Bot 私聊推送演练卡片，无任何外部发送"],
        });
        validateFeishuCard20(recapCard);
        const sentRecap = await lark.sendCardAsBot({
          userId: identity.openId,
          card: recapCard,
          notifyOnError: false,
        });

        return {
          status: "PASS",
          detail: `draftCardMsg=${String(sentDraft.message_id ?? "ok")}, recapCardMsg=${String(sentRecap.message_id ?? "ok")}`,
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
          const dryRunHandler = async (ev) => {
            cardEventsReceived += 1;
            const action = String(ev.actionValue.action ?? ev.actionName ?? "unknown");
            console.log(`\n   ↳ [card.action.trigger] received eventId=${ev.eventId} action=${action} (DRY-RUN, zero external send)`);
            return {
              ok: true,
              action: `${action}:dry-run`,
              updatedCard: buildResolvedDraftCard({
                status: "rejected",
                chatType: "p2p",
                chatName: "Smoke Test",
                senderName: "Smoke Harness",
                originalContent: "端到端冒烟测试草稿",
                analysis: "已成功收到真实飞书 Card 2.0 回调（Dry-Run 模式，未执行任何外部发送）。",
                replyText: String(ev.formValue.reply_text ?? "[Smoke Test Dry-Run]"),
                detailNote: `✅ 冒烟回调已收到（action=${action}，Dry-Run 拦截未外发）`,
              }),
            };
          };
          cardRouter.registerAction("draft:send", dryRunHandler);
          cardRouter.registerAction("send", dryRunHandler);
          cardRouter.registerAction("draft:reject", dryRunHandler);
          cardRouter.registerAction("reject", dryRunHandler);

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
          if (smokeDraftId) {
            console.log("   • Try clicking any button on the smoke card in Feishu (dry-run, safe).");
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

          const botStatus = botRouter.getStatus();
          cardRouter.stop();
          botRouter.stop();

          const detail = `cardEvents=${cardEventsReceived}, botDMs=${botMessagesReceived}, botUnavailableReason=${botStatus.unavailableReason ?? "none"}`;
          return {
            status: botStatus.unavailableReason ? "WARN" : "PASS",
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
