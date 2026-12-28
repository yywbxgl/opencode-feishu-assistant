#!/usr/bin/env node
/**
 * Real-environment end-to-end smoke test for `opencode-feishu-assistant`.
 *
 * Delegates core Steps 1–7 to the compiled `SmokeTestService` in `dist/index.js` so CLI &
 * plugin (`/feishu-smoke` & Bot DM `冒烟`) stay 100% in sync with zero drift.
 *
 * Safety invariants:
 * - Runs completely inside an isolated temporary directory (never touches ~/.config/opencode-feishu-assistant).
 * - Read-only by default; `--send-cards` ONLY sends labeled `[Smoke Test]` cards to the owner's own Bot DM.
 * - `--listen-events` runs standalone WebSocket listeners (`card.action.trigger` & `im.message.receive_v1`)
 *   in strict Dry-Run mode (zero external send, zero STYLE.md writes).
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

function formatMs(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`;
}

function printStep(step) {
  const badge = step.status === "PASS" ? "✅ PASS" : step.status === "WARN" ? "⚠️ WARN" : "❌ FAIL";
  console.log(`▶ ${step.name} ... ${badge} (${formatMs(step.elapsedMs)}) — ${step.detail}`);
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
    AssistantStorage,
    BotMessageRouter,
    CardActionRouter,
    LarkCliClient,
    SmokeTestService,
  } = pkg;

  console.log("================================================================");
  console.log(" opencode-feishu-assistant — Real-Environment E2E Smoke Test");
  console.log("================================================================");
  console.log(`Mode               : ${opts.sendCards ? "READ + OWNER-ONLY TEST CARDS" : "READ-ONLY"}`);
  if (opts.listenEventsSeconds > 0) {
    console.log(`Event stream check : ENABLED (${opts.listenEventsSeconds}s standalone dry-run)`);
  }
  console.log("");

  const lark = new LarkCliClient({
    defaultProfile: opts.profile || "default",
    ...(opts.cliPath ? { cliPath: opts.cliPath } : {}),
  });
  const smoke = new SmokeTestService(lark);

  const report = await smoke.run({
    dateLabel: opts.dateLabel || undefined,
    maxChats: opts.maxChats,
    sendCards: opts.sendCards,
    checkCognition: false,
    checkLiveRouters: false,
    keepTmp: opts.keepTmp,
    onStep: printStep,
  });

  const allSteps = [...report.steps];

  if (opts.listenEventsSeconds > 0) {
    const t0 = Date.now();
    const listenDir = fs.mkdtempSync(
      path.join(fs.existsSync("/tmp/opencode") ? "/tmp/opencode" : os.tmpdir(), "feishu-smoke-ws-"),
    );
    const listenStorage = new AssistantStorage(path.join(listenDir, "listen.db"));
    let cardRouter = null;
    let botRouter = null;
    try {
      const identity = await lark.getSelfIdentity();
      if (!identity.botAvailable) {
        const step = {
          name: "9. 独立双向长连接 Dry-Run 监听",
          status: "WARN",
          elapsedMs: Date.now() - t0,
          detail: "机器人身份不可用，跳过长连接监听",
        };
        allSteps.push(step);
        printStep(step);
      } else {
        let cardEvents = 0;
        let botDMs = 0;

        cardRouter = new CardActionRouter(listenStorage, lark, { selfOpenId: identity.openId });
        cardRouter.registerInterceptor((actionKey, ev) => {
          const res = smoke.handlePotentialSmokeCard(actionKey, ev);
          if (res) {
            cardEvents += 1;
            console.log(`   ↳ [card.action.trigger] received eventId=${ev.eventId} action=${actionKey} (DRY-RUN)`);
          }
          return res;
        });

        botRouter = new BotMessageRouter(listenStorage, lark, { selfOpenId: identity.openId });
        botRouter.setHandler(async (ev) => {
          botDMs += 1;
          console.log(`   ↳ [im.message.receive_v1] received owner DM messageId=${ev.messageId} len=${ev.content.length}`);
          await lark.sendTextAsBot({
            userId: identity.openId,
            text: `✅ [Smoke Test] 已收到你的机器人私聊消息（共 ${ev.content.length} 字），双向长连接正常！`,
          });
          return { ok: true };
        });

        await cardRouter.start();
        await botRouter.start();

        console.log(`\n   Listening for ${opts.listenEventsSeconds}s...`);
        if (report.smokeDraftId || report.smokeProposalId) {
          console.log("   • Try clicking buttons on the [Smoke Test] Draft / Style cards in Feishu (dry-run, safe).");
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
        const step = {
          name: `9. 独立双向长连接 Dry-Run 监听 (${opts.listenEventsSeconds}s)`,
          status: !cardRunning || botStatus.unavailableReason ? "WARN" : "PASS",
          elapsedMs: Date.now() - t0,
          detail: `cardRunning=${cardRunning}, cardEvents=${cardEvents}, botDMs=${botDMs}, botUnavailable=${botStatus.unavailableReason ?? "none"}`,
        };
        allSteps.push(step);
        printStep(step);
      }
    } catch (err) {
      const step = {
        name: "9. 独立双向长连接 Dry-Run 监听",
        status: "FAIL",
        elapsedMs: Date.now() - t0,
        detail: err instanceof Error ? err.message : String(err),
      };
      allSteps.push(step);
      printStep(step);
    } finally {
      cardRouter?.stop();
      botRouter?.stop();
      listenStorage.close();
      fs.rmSync(listenDir, { recursive: true, force: true });
    }
  }

  if (report.keptTmp) {
    console.log(`\nKept temporary smoke workspace at: ${report.tmpHome}`);
  }

  console.log("\n================================================================");
  console.log(" Smoke Summary");
  console.log("================================================================");
  for (const r of allSteps) {
    console.log(` [${r.status.padEnd(4)}] ${r.name} (${formatMs(r.elapsedMs)}) — ${r.detail}`);
  }
  const failed = allSteps.filter((r) => r.status === "FAIL").length;
  const warned = allSteps.filter((r) => r.status === "WARN").length;
  console.log(`\nTotal: ${allSteps.length} steps | PASS=${allSteps.length - failed - warned} | WARN=${warned} | FAIL=${failed}`);

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`\nSmoke test aborted: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
