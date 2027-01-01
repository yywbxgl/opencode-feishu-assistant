<p>
  <strong>English</strong> · <a href="./guide.zh-CN.md">简体中文</a> · <a href="./configuration.md">Configuration</a> · <a href="../README.md">← Back to README</a>
</p>

# Usage Guide & FAQ

This guide covers everything you need after installation: Feishu permissions & event setup, everyday workflows on desktop and mobile, editing local Markdown memory safely, and troubleshooting common issues.

---

## 1. Feishu Permissions & Event Checklist

The plugin delegates all Feishu API and WebSocket calls to the official **[`lark-cli`](https://github.com/larksuite/cli)** using your signed-in account.

| Capability | Required `lark-cli` / Feishu App Setup | If Missing |
| :--- | :--- | :--- |
| **Core reading & sending** (Inbox, Group Archive, Daily Digest, Card Sending) | `lark-cli` signed in as user + bot identity available (`lark-cli auth status`) | Core jobs cannot poll chats or push cards to you |
| **Interactive Card Buttons** (Approve / Edit / Reject / Apply Style) | Feishu app long-connection event `card.action.trigger` enabled | Cards still arrive, but clicking buttons won't trigger callbacks |
| **Mobile Bot DM Quick Commands** (`status`, `triage`, `digest`, etc.) | Feishu app event `im.message.receive_v1` + scope `im:message.p2p_msg:readonly` | Bot DM listener gracefully degrades; inbox cards, archive, and digests keep working normally |
| **Personal Recap Meetings** (optional) | Calendar & VC meeting read scopes on your user token | Recap still builds cleanly from your sent messages and warns about skipped meetings |

### One-Command Self-Check

Run `/feishu-smoke` in OpenCode (or send `smoke` to your Feishu Bot) anytime after setup or upgrades. It runs an isolated 9-step end-to-end check covering auth, Feed Tags, SQLite FTS5 archive, read-only inbox poll, personal recap evidence, style/Card 2.0 validation, L1 model probe, optional labeled `[Smoke Test]` Dry-Run cards, and live WebSocket listeners — **never modifying your real database or `STYLE.md` and never sending external messages**.

> Add `--no-cards` (or `smoke no-cards`) to run read-only without pushing test cards.

---

## 2. Everyday Workflows

### Manage Tracked Project Groups via Feishu Chat Tags

You don't need to maintain chat IDs in config files:

1. In Feishu, create **Feed Groups / Chat Tags** (e.g. `Project Alpha`, `Platform Team`) and drag relevant project groups into them.
2. `archive-sync` automatically discovers groups from your tags every 15 minutes and indexes them into local SQLite FTS5 for zero-rate-limit search.
3. Want to stop tracking a group or add a new project? Just drag it out of / into a tag in Feishu.
4. Don't use Feishu tags yet? Enable `modules.archive.includeShortcuts: true` (via `/feishu-init` or `config.json`) to sync your pinned chats instead.

### Hand Off Any Message Manually with Feishu Red Flag (`flagTrigger`)

By default, inbox triage only watches **unread & unreplied** DMs and `@mentions`. If you want to manually delegate an already-read message or any group message (e.g. a bug report with logs) to the assistant:

1. Enable `modules.inbox.flagTrigger: true` (during `/feishu-init` or in `config.json`).
2. In Feishu (desktop or mobile), click **Flag (小红旗)** on any message.
3. On the next poll cycle, the assistant picks it up for triage/research, pushes an approval card to you, and **automatically removes the flag** once accepted.

### Control from Your Phone via Bot DM Quick Commands

Send short commands directly to your Feishu Bot in a 1-on-1 DM (0 LLM tokens, strictly restricted to your own `open_id`):

| Command | Action |
| :--- | :--- |
| `status` / `状态` | Compact mobile-friendly summary of listeners, per-module config & schedules, codebases, and stats |
| `drafts` / `草稿` | List currently pending reply drafts |
| `triage` / `巡检` | Trigger an immediate inbox poll cycle |
| `digest` / `晚报` | Generate today's dual-track evening digest (append `YYYY-MM-DD` to backfill a past date) |
| `style` / `风格` | Trigger a weekly style & stale project-brief cleanup review |
| `smoke` / `冒烟` | Run the isolated 9-step end-to-end smoke test (add `只读` / `--no-cards` to skip test cards) |
| `help` / `帮助` | Show quick command list |

> Open-ended Q&A, deep project chat searches, and codebase investigations stay inside OpenCode sessions rather than Bot DM.

### Editing Local Markdown Memory Safely

All personal memory lives in `~/.config/opencode-feishu-assistant/` as plain Markdown:

- **`STYLE.md`** — Edit tone, reply/L0 rules, or contact preferences directly anytime. Keep the existing section headings so weekly style proposals (including pruning redundant/conflicting rules) round-trip cleanly (custom sections outside the standard headings will be overwritten when you approve a style proposal).
- **`KNOWLEDGE.md`** — A single human-maintained project knowledge file that the assistant reads strictly **read-only** and **never overwrites**. Organize notes under `## <PROJECT>` headings (plus optional `## Global` or free-form bullets) for project background, aliases, fixed stances, off-group decisions, key links, or corrections. Injected alongside its file `mtime` into inbox triage and daily digest distillation: static facts prefer your manual notes, while dynamic status conflicts are reconciled against newer verified group evidence (with discrepancies briefly flagged in L2 draft `analysis`).
- **`daily/YYYY-MM.md`** — Monthly personal work recaps ordered newest-first (`## YYYY-MM-DD`). Re-running `/feishu-digest YYYY-MM-DD` only refreshes that specific date section and preserves all other dates verbatim (including manual edits). The assistant can also search these recaps across months via `feishu.read_daily_recap` when a question involves recent 1:1 chats, meetings, or weekly summaries.
- **`projects/<PROJECT>.md`** — Living project briefs auto-rendered from SQLite (`project_briefs`) after each daily digest or weekly stale-risk cleanup; `projects/INDEX.md` is regenerated automatically. Manual edits directly to `projects/<PROJECT>.md` will be overwritten on the next refresh — keep persistent manual facts/corrections in `KNOWLEDGE.md`, or ask the assistant in OpenCode to update the auto brief via `feishu.save_project_brief`.
- **Backup & Migration** — Copy the entire `~/.config/opencode-feishu-assistant/` folder to another machine (or point `FEISHU_ASSISTANT_HOME` to a synced folder) to keep your config, style, digests, and SQLite archive intact.

---

## 3. Troubleshooting FAQ

### Clicking Approve / Reject on a Feishu card does nothing

1. Run `/feishu-status` (or send `status` to your bot) and check whether **Card Callback (`卡片`)** is online.
2. Verify that `card.action.trigger` long-connection event subscription is enabled in your Feishu app console.
3. Run `/feishu-smoke` and click a button on the `[Smoke Test]` card to verify live callbacks end-to-end.

### Sending commands to the Bot DM gets no reply

1. Check `/feishu-status` → `botChat.listener`. If `unavailableReason` mentions `im:message.p2p_msg:readonly` or `im.message.receive_v1`, enable that scope and event subscription in your Feishu app console and restart OpenCode.
2. Make sure you are messaging the bot in a **1-on-1 DM from your own signed-in Feishu account** — group messages and other users are intentionally ignored (fail-closed).

### Why was a message skipped (no draft card created)?

Common intentional filters (designed to protect your attention):
- **Pure ack / closing message (L0 skip):** Messages like `"ok"`, `"收到"`, `"谢谢"`, `"好的"` are skipped without creating a draft.
- **Already read or already replied:** Unread polling skips messages you already read or replied to manually. (Use **Flag / 小红旗** if you still want the assistant to handle a read message.)
- **Consecutive P2P messages batched:** Fresh P2P messages wait `debounceSeconds` (default 20s) so multi-message bursts produce **1 combined card** instead of spamming you.
- **Active hours paused:** If `modules.inbox.activeHours.enabled` is `true`, automatic polling pauses outside your configured window.

### Why is one-click Send disabled on some approval cards?

For **external cross-company chats** (`isExternal`), the plugin highlights the card in orange and **disables one-click sending server-side** as a safety guardrail. You can still review/copy the drafted reply and send it manually in Feishu.

### Will opening multiple OpenCode windows cause duplicate runs or duplicate cards?

No. All OpenCode instances sharing the same `FEISHU_ASSISTANT_HOME` coordinate through a **SQLite Leader Lease** (`assistant.db`):
- Only **one** Leader instance runs scheduled jobs and WebSocket listeners.
- Additional windows run in Follower mode and automatically promote to Leader if the original window exits.

### How do I change the AI models used by the assistant?

Configure models natively in `~/.config/opencode/opencode.jsonc`:
- **Stateless L1 tasks** (daily digests, style reviews, fast inbox routing/quick replies) automatically follow OpenCode's top-level `"model"`.
- **Deep L2 research sessions** follow `"agents": { "feishu-assistant": { "model": "provider/model#variant" } }`.
