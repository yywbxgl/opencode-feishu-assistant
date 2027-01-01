<div align="center">

<p>
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

# opencode-feishu-assistant

**A self-evolving personal Feishu / Lark AI assistant built on OpenCode.**

*Context-aware reply drafts (your approval first) · Living project memory · Daily project & work digests · Learns your personal style*

<p>
  <a href="https://www.npmjs.com/package/opencode-feishu-assistant"><img src="https://img.shields.io/npm/v/opencode-feishu-assistant?color=369eff&label=npm&labelColor=111827&logo=npm&style=flat-square" alt="npm version" /></a>
  <a href="https://github.com/yywbxgl/opencode-feishu-assistant/actions/workflows/ci-publish.yml"><img src="https://img.shields.io/github/actions/workflow/status/yywbxgl/opencode-feishu-assistant/ci-publish.yml?branch=main&label=CI&labelColor=111827&logo=githubactions&logoColor=white&style=flat-square" alt="CI Status" /></a>
  <a href="https://github.com/yywbxgl/opencode-feishu-assistant"><img src="https://img.shields.io/badge/OpenCode-Plugin-7c3aed?labelColor=111827&style=flat-square" alt="OpenCode Plugin" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-f59e0b?labelColor=111827&style=flat-square" alt="MIT License" /></a>
  <a href="https://github.com/yywbxgl/opencode-feishu-assistant/stargazers"><img src="https://img.shields.io/github/stars/yywbxgl/opencode-feishu-assistant?color=ffcb47&labelColor=111827&logo=github&style=flat-square" alt="GitHub Stars" /></a>
</p>

<p>
  <a href="#why-this-plugin">Features</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#commands">Commands</a> ·
  <a href="./docs/guide.md">Guide & FAQ</a> ·
  <a href="./docs/configuration.md">Configuration</a> ·
  <a href="#star-history">Star History</a>
</p>

</div>

---

A self-evolving personal Feishu / Lark assistant built on OpenCode. It watches unread DMs and `@mentions`, digs through past chats, local codebases, and project docs, and sends editable reply cards straight to your Feishu — **nothing is ever sent until you review and click Approve**. Over time, it continuously distills project knowledge from your work groups and learns your tone and terminology from your replies and edits, becoming **an assistant that understands you better every day**.

## Why This Plugin

- 🛡️ **Drafts Ready, You Stay in Control**
  Watches unread DMs and `@mentions`, checks relevant chat history, codebases, and docs, then sends an **editable reply card** straight to your Feishu. Edit if needed and click **Send** — it goes out from your own account. The AI can never message anyone behind your back.

- 🔕 **Smart Noise Filtering, Batching, Opt-In Flag Trigger & Safety Guards**
  Automatically skips messages you already read or replied to, ignores bots, debounces and batches consecutive P2P messages from the same chat into a single approval card, silently greys out outdated drafts (and blocks duplicate sends) if you already replied manually in the original chat, forwards `@All` announcements cleanly with zero AI tokens, disables one-click sending for external cross-company chats, and optionally supports `modules.inbox.flagTrigger` (off by default) so flagging any read or group message in Feishu hands it to the assistant and auto-cancels the flag once accepted.

- 🏷️ **Tag-Based Group Memory**
  Syncs project groups right from your existing **Feishu chat tags** into a fast local search index (or falls back to pinned chats via `includeShortcuts` if you don't use tags yet). Need to track a new project group or mute an old one? Just drag it between tags in Feishu — no config file editing required.

- 🌙 **Two Clean Daily Digests Every Evening**
  Delivers two separate evening summaries to your Feishu: a **Project Progress Digest** (saved to local `projects/*.md`) and a **Personal Work Recap** (archived newest-first in monthly `daily/YYYY-MM.md`) built from what you actually sent and meetings you actually attended — factual, concise, and free of nagging to-do lists.

- ✨ **Learns Your Writing Style & Keeps Project Briefs Tidy**
  Each week, reviews your real replies, draft edits/rejections, and project briefs in a single checklist card (zero extra notifications) to propose updates to `STYLE.md` and prune stale project risks from `projects/*.md`. Keep what you like, uncheck the rest, and apply in one click.

- ⚡ **3-Tier Cognition & OpenCode Mobile Push**
  Uses OpenCode V2's native stateless generation (`experimental.generate`) for fast, session-free daily digests, style reviews, and simple inbox replies — only spawning full research sessions for complex technical investigations, paired with native **OpenCode Mobile App push notifications**.

- 💬 **Owner-Only Bot DM Quick Commands**
  Send quick commands (`help`, `status`, `drafts`, `triage`, `digest`, `style`, `smoke`) directly to your Feishu Bot from your phone to inspect status or trigger jobs on demand (0 LLM tokens), while keeping open-ended Q&A and deep research inside OpenCode. Strictly fail-closed to your own `open_id` in P2P DMs.

- 📝 **Markdown-First Local Memory**
  Human-editable `STYLE.md`, read-only manual `KNOWLEDGE.md`, `daily/YYYY-MM.md`, and `projects/*.md` live right inside `~/.config/opencode-feishu-assistant/`, synced cleanly with SQLite FTS5 and Feishu interactive cards — zero external Wiki setup required, cross-platform pure TypeScript with zero native build tools.

---

## How It Works

```mermaid
flowchart LR
    A["💬 Feishu / Lark<br/>DMs · @Mentions · Tagged Groups"] --> B["🤖 OpenCode Assistant<br/>Finds Context · Researches · Drafts"]
    B --> C["📩 Interactive Card to You<br/>Review & Edit in Feishu"]
    C -- "Only when you click Send" --> D["✅ Sent as Your Account<br/>Zero Auto-Sending"]
```

---

## Quick Start

### Recommended: Install with OpenCode Agent

Paste this into **OpenCode** and let your agent guide you through the entire setup (installing & signing into Feishu's official CLI if needed, adding the plugin, and running initialization):

```text
Please read https://raw.githubusercontent.com/yywbxgl/opencode-feishu-assistant/main/README.md and guide me through installing and setting up opencode-feishu-assistant — check if the official Feishu/Lark CLI (lark-cli) is installed and logged in, help me install or sign in if needed, install the plugin into OpenCode, restart if necessary, and walk me through /feishu-init.
```

### Prerequisites

- **OpenCode** (V2)
- **[`lark-cli`](https://github.com/larksuite/cli)** — Official Feishu / Lark CLI tool (installed and signed in)

### Installation Steps

1. **Verify `lark-cli` login** (if not installed yet, see [larksuite/cli](https://github.com/larksuite/cli)):

   ```bash
   lark-cli auth status
   ```

2. **Install the plugin into OpenCode:**

   ```bash
   opencode plugin add opencode-feishu-assistant@latest
   ```

3. **Restart OpenCode and run the setup wizard:**

   ```text
   /feishu-init
   ```

> All four core modules (**Inbox Triage**, **Group Memory**, **Daily Digest**, and **Style Learning**, plus **Bot DM**) are enabled by default out of the box for your signed-in Feishu account. Run `/feishu-init` anytime to review modules, opt into Feishu flag-trigger (`flagTrigger`), map/exclude chat tags (or fall back to pinned chats), or auto-scan optional local `codebases`.
>
> 📖 See **[Usage Guide & FAQ](./docs/guide.md)** for Feishu permissions/events, mobile commands, and troubleshooting, or **[Configuration Reference](./docs/configuration.md)** for the full `config.json` schema.
>
> 💡 **Works even better with `opencode-mem`:** Pairing this plugin with **`opencode-mem`** delivers stronger long-term personal-assistant evolution with zero overlap — `opencode-mem` manages cross-project personal memory and dreaming across your OpenCode sessions, while `opencode-feishu-assistant` focuses cleanly on Feishu communication style (`STYLE.md`), local group archive, daily recaps (`daily/YYYY-MM.md`), and living project docs (`projects/*.md`).

---

## Commands

| Command | What It Does |
| :--- | :--- |
| `/feishu-init` | One-round interactive setup wizard (check `lark-cli` login, toggle modules & `flagTrigger`, map/exclude chat tags or fall back to pinned chats, auto-scan optional local `codebases`, and bootstrap `STYLE.md`) |
| `/feishu-status` | View assistant health, enabled modules, archive tag rules, configured `codebases`, and recent runs |
| `/feishu-triage` | Check your inbox and draft replies right now |
| `/feishu-digest` | Generate today's project & personal digest now (supports `YYYY-MM-DD`) |
| `/feishu-style` | Run a weekly style and stale project-brief cleanup review and send a checklist card |

---

## Privacy & Local Data

- **Your data stays local:** Personal settings and local chat cache live exclusively in `~/.config/opencode-feishu-assistant/` (customizable via `FEISHU_ASSISTANT_HOME`), completely separate from the plugin package. See the **[Configuration Reference](./docs/configuration.md)** for the full `config.json` schema, defaults, and tuning recipes.
- **No silent actions:** External messages are never sent by the AI directly, and `STYLE.md` is never overwritten without your confirmation.
- **Native OpenCode permissions, anti-bypass guardrails & model control:** Out of the box, `feishu-assistant` adds default `ask` guardrails for direct `*lark-cli*` shell invocations and the `lark-im` skill (without downgrading stricter user `deny` rules), and background sessions already notify you via Feishu bot DM + OpenCode Mobile Push whenever permission approval is required. To also guard all other agents/subagents against direct CLI sends or customize the L2 research model, configure `~/.config/opencode/opencode.jsonc` directly (L1 stateless tasks automatically follow OpenCode's top-level `model`):

  ```jsonc
  {
    "$schema": "https://opencode.ai/config.json",
    "model": "provider/default-model",
    "permissions": [
      { "action": "shell", "resource": "*lark-cli*+messages-send*", "effect": "ask" },
      { "action": "shell", "resource": "*lark-cli*+messages-reply*", "effect": "ask" },
      { "action": "shell", "resource": "*lark-cli*im/v1/messages*", "effect": "ask" }
    ],
    "agents": {
      "feishu-assistant": {
        "model": "provider/research-model#high",
        "permissions": [
          { "action": "shell", "resource": "*lark-cli*", "effect": "ask" },
          { "action": "skill", "resource": "lark-im", "effect": "ask" },
          { "action": "edit", "resource": "*", "effect": "deny" },
          { "action": "shell", "resource": "git push *", "effect": "deny" }
        ]
      }
    }
  }
  ```

---

## Development

```bash
npm install
npm run typecheck
npm test
npm run build

# Optional real-environment E2E smoke test (isolated temp directory, read-only by default):
npm run smoke
npm run smoke -- --send-cards --listen-events 30
```

---

## Star History

If this plugin saves you time on Feishu every day, a ⭐ on GitHub helps others discover it!

<a href="https://www.star-history.com/#yywbxgl/opencode-feishu-assistant&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=yywbxgl/opencode-feishu-assistant&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=yywbxgl/opencode-feishu-assistant&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=yywbxgl/opencode-feishu-assistant&type=Date" />
  </picture>
</a>

---

## License

[MIT](./LICENSE)
