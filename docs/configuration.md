<p>
  <strong>English</strong> · <a href="./configuration.zh-CN.md">简体中文</a> · <a href="./guide.md">Guide & FAQ</a> · <a href="../README.md">← Back to README</a>
</p>

# Configuration Reference

`opencode-feishu-assistant` works out of the box with **zero configuration** once `lark-cli` is signed in. All settings have safe defaults, so you only need to write the fields you want to customize (or let `/feishu-init` generate them for you).

---

## 1. Local Data Directory

All personal data stays outside the plugin package in:

```text
~/.config/opencode-feishu-assistant/   # Overridable via FEISHU_ASSISTANT_HOME
├── config.json        # Plugin settings, module switches, schedules, archive rules & local codebases
├── STYLE.md           # Personal reply tone, rules & contact preferences (human-editable)
├── KNOWLEDGE.md       # Human-maintained project knowledge (read-only to the assistant, never auto-overwritten)
├── daily/
│   └── YYYY-MM.md     # Monthly personal daily work recaps (newest-first)
├── projects/
│   ├── INDEX.md       # Overview table of all tracked projects
│   └── <PROJECT>.md   # Living project briefs distilled from tagged Feishu groups
└── assistant.db       # Local SQLite database (FTS5 group archive, drafts, cursors, leader lease)
```

> **Where do model & permission settings live?**
> Model selection (top-level `model` for stateless L1 tasks, `agents.feishu-assistant.model` for L2 deep research) and tool permissions are configured natively in `~/.config/opencode/opencode.jsonc` — see [Privacy & Local Data](../README.md#privacy--local-data).
> General cross-session instructions or personal reference links for L2 can be placed in your global `~/.config/opencode/AGENTS.md`.

---

## 2. Complete Default `config.json`

Every field below is optional. Missing keys automatically fall back to their default values.

```jsonc
{
  "timezone": "Asia/Shanghai",
  "lark": {
    // Optional explicit path to `lark-cli`; omit to auto-detect from LARK_CLI_PATH / ~/.local/bin / PATH
    // "cliPath": "/usr/local/bin/lark-cli"
  },
  "modules": {
    "inbox": {
      "enabled": true,
      "pollIntervalSeconds": 60,
      "debounceSeconds": 20,
      "includeAtAll": true,
      "flagTrigger": false,
      "activeHours": {
        "enabled": false,
        "start": "08:30",
        "end": "22:00",
        "weekdaysOnly": false
      }
    },
    "archive": {
      "enabled": true,
      "syncCron": "*/15 * * * *",
      "retentionDays": 180,
      "maxDbSizeMb": 400,
      "includeTags": [],
      "excludeTags": [],
      "tagRules": {},
      "excludeChatIds": [],
      "includeShortcuts": false
    },
    "dailyDigest": {
      "enabled": true,
      "cron": "0 22 * * *",
      "projectBrief": {
        "enabled": true
      },
      "personalRecap": {
        "enabled": true,
        "includeMeetings": true
      }
    },
    "styleReview": {
      "enabled": true,
      "cron": "0 14 * * 5",
      "lookbackDays": 7
    },
    "botChat": {
      "enabled": true
    }
  },
  "codebases": [],
  "runtime": {
    // Optional working directory for background L2 sessions; defaults to your home directory (~)
    // "sessionDirectory": "/path/to/workspace",
    "mobilePush": true,
    "autoStart": true
  }
}
```

> **Note:** `config.json` is standard JSON (no comments). Remove `//` comments when copying into your own file. After manual edits, restart OpenCode or run `/feishu-init` / `feishu.update_config` to reload scheduled jobs.

---

## 3. Field-by-Field Reference

### Top-Level & `lark`

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `timezone` | `string` | `"Asia/Shanghai"` | IANA timezone used by all cron schedules, active hours, and daily recap date boundaries. |
| `lark.cliPath` | `string` | *(auto)* | Optional path to the `lark-cli` binary. Must be edited manually in `config.json` (agents cannot modify it). |

### `modules.inbox` — Inbox Triage & Approval Cards

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | Enable unread DM & `@mention` polling. |
| `pollIntervalSeconds` | `integer` (`15`–`3600`) | `60` | Polling interval in seconds. |
| `debounceSeconds` | `integer` (`0`–`120`) | `20` | Wait window for fresh P2P bursts so consecutive messages from the same chat are batched into a single approval card. |
| `includeAtAll` | `boolean` | `true` | Forward `@All` group announcements as lightweight 0-token notice cards. |
| `flagTrigger` | `boolean` | `false` | Opt-in manual trigger: flagging (red flag) any read or group message in Feishu hands it to inbox triage and auto-cancels the flag once accepted. |
| `activeHours.enabled` | `boolean` | `false` | When `true`, pauses automatic `inbox-poll` outside the configured time window. |
| `activeHours.start` | `"HH:mm"` | `"08:30"` | Active window start time (24h, inclusive). |
| `activeHours.end` | `"HH:mm"` | `"22:00"` | Active window end time (24h, exclusive). |
| `activeHours.weekdaysOnly` | `boolean` | `false` | When `true`, only runs `inbox-poll` Monday–Friday. |

### `modules.archive` — Tag-Based Group Archive (SQLite FTS5)

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | Enable background syncing of watched project groups into local SQLite FTS5. |
| `syncCron` | `string` (5-field cron) | `"*/15 * * * *"` | Group archive sync schedule. |
| `retentionDays` | `integer` (`7`–`3650`) | `180` | Minimum retention protection window (days). Messages newer than this are never pruned. |
| `maxDbSizeMb` | `integer` (`10`–`10240`) | `400` | Soft DB watermark (MB). Expired messages older than `retentionDays` are pruned only when active DB usage exceeds this threshold. |
| `includeTags` | `string[]` | `[]` | Optional allowlist of Feishu Feed Tag names. Empty means all non-excluded tags. |
| `excludeTags` | `string[]` | `[]` | Feishu Feed Tag names to ignore (e.g. social or personal chat tags). |
| `tagRules` | `Record<string, TagRule>` | `{}` | Per-tag overrides keyed by exact Feishu tag name: `{ "project": "SHORT_NAME", "enabled": true, "includeBots": false }`. |
| `excludeChatIds` | `string[]` | `[]` | Specific group `chat_id`s (`oc_xxx`) to skip even if they belong to a watched tag or shortcut. |
| `includeShortcuts` | `boolean` | `false` | Also sync pinned Feishu chats (置顶群). Useful if you don't organize chats with Feishu tags yet. |

> Spaces and path separators in tag/project names are sanitized automatically when generating `projects/<PROJECT>.md` filenames.

### `modules.dailyDigest` — Dual-Track Daily Evening Digest

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | Enable the daily evening digest job. |
| `cron` | `string` (5-field cron) | `"0 22 * * *"` | Daily digest trigger time. |
| `projectBrief.enabled` | `boolean` | `true` | Track 1: update `projects/*.md` and push the Project Progress Digest card. |
| `personalRecap.enabled` | `boolean` | `true` | Track 2: archive to `daily/YYYY-MM.md` and push the Personal Work Recap card. |
| `personalRecap.includeMeetings` | `boolean` | `true` | Include attended Feishu meetings & meeting summaries as personal recap evidence. |

### `modules.styleReview` — Weekly Style & Brief Hygiene Review

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | Enable weekly style & stale project-brief cleanup proposals. |
| `cron` | `string` (5-field cron) | `"0 14 * * 5"` | Weekly review schedule (default: Fridays at 14:00). |
| `lookbackDays` | `integer` (`1`–`90`) | `7` | Days of outgoing replies and draft feedback to analyze. |

### `modules.botChat` — Owner-Only Bot DM Quick Commands

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | Enable owner-only Feishu Bot DM listener (`status`, `drafts`, `triage`, `digest`, `style`, `smoke`, `help`). Strictly fail-closed to your own `open_id`. |

### `codebases` — Optional Local Repositories (L1 Routing & L2 Research)

Each entry in `codebases` tells the L1 router when an incoming technical question should be escalated to L2 research, and tells L2 where the repo lives on disk:

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `name` | `string` | *(required)* | Short repository identifier (e.g. `"alpha"`). |
| `path` | `string` | *(required)* | Absolute local path to the repository. |
| `keywords` | `string[]` | `[]` | Project aliases, module names, or protocol acronyms used by L1 routing. |
| `description` | `string` | `""` | Short summary of what this repository contains. |

### `runtime`

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `sessionDirectory` | `string` | `~` | Optional directory where background L2 research sessions are created. |
| `mobilePush` | `boolean` | `true` | Send native push notifications to the OpenCode Mobile App for L2 tasks and permission prompts. |
| `autoStart` | `boolean` | `true` | Auto-acquire leader lease and start background scheduler/listeners on plugin load. |

---

## 4. Common Recipes

### Minimal Setup: Enable Flag Trigger + Map Chat Tags + Exclude Casual Tag

```json
{
  "modules": {
    "inbox": {
      "flagTrigger": true
    },
    "archive": {
      "excludeTags": ["Casual"],
      "tagRules": {
        "Project Alpha Core": { "project": "ALPHA", "enabled": true, "includeBots": false },
        "Platform Team": { "project": "PLAT", "enabled": true, "includeBots": false }
      }
    }
  }
}
```

### Don't Use Feishu Tags? Sync Pinned Chats Instead

```json
{
  "modules": {
    "archive": {
      "includeShortcuts": true
    }
  }
}
```

### Work-Hours Only Inbox Polling (Mon–Fri 09:00–19:30)

```json
{
  "modules": {
    "inbox": {
      "activeHours": {
        "enabled": true,
        "start": "09:00",
        "end": "19:30",
        "weekdaysOnly": true
      }
    }
  }
}
```

### Register Local Codebases for Technical Triage

```json
{
  "codebases": [
    {
      "name": "demo-service",
      "path": "/path/to/demo-service",
      "keywords": ["DEMO", "auth", "gateway"],
      "description": "Core backend service repository"
    }
  ]
}
```
