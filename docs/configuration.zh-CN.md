<p>
  <a href="./configuration.md">English</a> · <strong>简体中文</strong> · <a href="./guide.zh-CN.md">使用与排障</a> · <a href="../README.zh-CN.md">← 返回 README</a>
</p>

# 配置说明手册

只要完成 `lark-cli` 登录，`opencode-feishu-assistant` 支持**零配置开箱即用**。所有字段均带有安全默认值，你只需在 `config.json` 中填写需要覆盖的项（或直接运行 `/feishu-init` 一轮交互生成）。

---

## 1. 本地数据目录结构

所有个人配置与本地记忆完全独立于插件代码，默认保存在：

```text
~/.config/opencode-feishu-assistant/   # 可通过环境变量 FEISHU_ASSISTANT_HOME 自定义
├── config.json        # 插件配置（模块开关、定时周期、归档规则、本地代码库）
├── STYLE.md           # 个人回复风格、过滤规则与联系人偏好（可直接手改）
├── KNOWLEDGE.md       # 人工维护的项目知识库（程序只读、永不自动覆盖，与自动活文档按时间与证据裁决）
├── daily/
│   └── YYYY-MM.md     # 按月倒序归档的个人每日工作回顾
├── projects/
│   ├── INDEX.md       # 项目活文档总览索引表
│   └── <PROJECT>.md   # 从飞书项目群持续提炼的三段式项目活文档
└── assistant.db       # 本地 SQLite 数据库（FTS5 群聊归档、草稿、游标与 Leader 租约）
```

> **模型与权限在哪配？**
> 模型选择（OpenCode 顶层 `model` 供无状态 L1 使用，`agents.feishu-assistant.model` 供 L2 深度调研使用）与工具权限守卫原生配置在 `~/.config/opencode/opencode.jsonc`——参见 [隐私与本地数据](../README.zh-CN.md#隐私与本地数据)。
> 若希望 L2 及平时所有 OpenCode 会话都能参考通用的个人说明或外部文档入口，直接写入全局 `~/.config/opencode/AGENTS.md` 即可。

---

## 2. 完整默认 `config.json` 参考

下方所有字段均可省略，未写字段自动采用默认值：

```jsonc
{
  "timezone": "Asia/Shanghai",
  "lark": {
    // 可选：显式指定 lark-cli 路径；省略时自动查找 LARK_CLI_PATH / ~/.local/bin / PATH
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
    // 可选：后台 L2 调研会话的默认工作目录；省略时默认为用户主目录（~）
    // "sessionDirectory": "/path/to/workspace",
    "mobilePush": true,
    "autoStart": true
  }
}
```

> **提示**：`config.json` 为标准 JSON 格式（不支持注释），复制使用时请去掉 `//` 注释行。手动编辑保存后，重启 OpenCode（或通过 `/feishu-init` / `feishu.update_config` 写入）即可重新加载定时任务；也可给机器人私聊发送 `状态` 快速核对生效配置。

---

## 3. 逐项字段速查

### 顶层与 `lark`

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `timezone` | `string` | `"Asia/Shanghai"` | 统一时区，用于所有定时任务、活跃时段与个人日报日期切分。 |
| `lark.cliPath` | `string` | *（自动探测）* | 可选显式指定 `lark-cli` 可执行文件路径。出于安全考虑，仅支持手动编辑 `config.json` 修改，Agent 无权篡改。 |

### `modules.inbox` — 收件箱分诊与审批卡片

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | 是否开启未读私聊与 `@我` 消息自动巡检。 |
| `pollIntervalSeconds` | `integer`（`15`–`3600`） | `60` | 轮询周期（秒）。 |
| `debounceSeconds` | `integer`（`0`–`120`） | `20` | 单聊连发消息的合批等待窗口（秒），避免同会话短时间连发刷出多张碎片卡片。 |
| `includeAtAll` | `boolean` | `true` | 是否将 `@所有人` 群公告以 0-Token 轻量通知卡转发给自己。 |
| `flagTrigger` | `boolean` | `false` | 可选手动触发开关：开启后，在飞书给任意已读或群聊消息点「标记（小红旗）」即可交办助理研判，受理后自动取消红旗。 |
| `activeHours.enabled` | `boolean` | `false` | 开启后仅在指定活跃时段内执行自动 `inbox-poll` 巡检。 |
| `activeHours.start` | `"HH:mm"` | `"08:30"` | 活跃时段起始时间（24 小时制，包含）。 |
| `activeHours.end` | `"HH:mm"` | `"22:00"` | 活跃时段结束时间（24 小时制，不包含）。 |
| `activeHours.weekdaysOnly` | `boolean` | `false` | 为 `true` 时仅周一至周五执行自动巡检。 |

### `modules.archive` — 基于飞书标签的群聊归档（SQLite FTS5）

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | 是否开启后台项目群增量归档与本地全文检索。 |
| `syncCron` | `string`（5 段 Cron） | `"*/15 * * * *"` | 群聊归档同步周期。 |
| `retentionDays` | `integer`（`7`–`3650`） | `180` | 最小保留保护期（天），期内消息绝不被清理。 |
| `maxDbSizeMb` | `integer`（`10`–`10240`） | `400` | 数据库有效体积水位（MB），仅超水位时才会按时间淘汰早于 `retentionDays` 的旧消息。 |
| `includeTags` | `string[]` | `[]` | 可选飞书会话标签白名单；为空表示同步全部未排除的标签。 |
| `excludeTags` | `string[]` | `[]` | 要忽略的飞书会话标签名列表（如闲聊、生活类标签）。 |
| `tagRules` | `Record<string, TagRule>` | `{}` | 按精确飞书标签名配置的覆盖规则：`{ "project": "短项目名", "enabled": true, "includeBots": false }`。 |
| `excludeChatIds` | `string[]` | `[]` | 单独忽略的群 `chat_id`（`oc_xxx`），即便该群位于受监控标签或置顶列表中也跳过。 |
| `includeShortcuts` | `boolean` | `false` | 是否同时纳入飞书置顶群（适合尚未建立飞书会话标签的用户）。 |

> 标签名或项目名中的空格、斜杠等特殊字符会在生成 `projects/<PROJECT>.md` 文件名时自动安全清洗为下划线。

### `modules.dailyDigest` — 每日双轨晚报

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | 是否开启每日晚报定时任务。 |
| `cron` | `string`（5 段 Cron） | `"0 22 * * *"` | 每日晚报触发时间（默认每晚 22:00）。 |
| `projectBrief.enabled` | `boolean` | `true` | 轨道一：增量更新本地 `projects/*.md` 并推送「项目进展晚报」卡片。 |
| `personalRecap.enabled` | `boolean` | `true` | 轨道二：按月倒序写入 `daily/YYYY-MM.md` 并推送「个人工作回顾」卡片。 |
| `personalRecap.includeMeetings` | `boolean` | `true` | 个人工作回顾是否自动采集当天实际参加的飞书会议及纪要。 |

### `modules.styleReview` — 每周风格与活文档整理

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | 是否开启每周回复风格自进化与过期项目风险清理提案。 |
| `cron` | `string`（5 段 Cron） | `"0 14 * * 5"` | 定时复盘时间（默认每周五 14:00）。 |
| `lookbackDays` | `integer`（`1`–`90`） | `7` | 复盘回看的近期发出回复与草稿反馈天数。 |

### `modules.botChat` — 仅本人机器人私聊快捷指令

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | 开启仅授权本人单聊的机器人快捷指令监听（`状态` / `草稿` / `巡检` / `晚报` / `风格` / `冒烟` / `帮助`），严格 fail-closed。 |

### `codebases` — 可选本地代码库（供 L1 路由与 L2 调研）

配置后，L1 快速路由可根据关键词识别技术问题并升级给 L2，L2 会直接定位对应本地目录查证：

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `name` | `string` | *（必填）* | 代码库短名称（如 `"demo-repo"`）。 |
| `path` | `string` | *（必填）* | 本地代码库绝对路径。 |
| `keywords` | `string[]` | `[]` | 项目代号、模块名或技术关键词，供 L1 判断是否需要查代码。 |
| `description` | `string` | `""` | 代码库简要说明。 |

### `runtime` — 运行时选项

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `sessionDirectory` | `string` | `~` | 可选后台 L2 调研会话的默认工作目录。 |
| `mobilePush` | `boolean` | `true` | L2 后台调研与权限确认时联动 OpenCode 手机 App 原生推送。 |
| `autoStart` | `boolean` | `true` | 插件加载时是否自动抢占 Leader 租约并启动定时调度与长连接监听。 |

---

## 4. 常见配置示例

### 推荐精简配置：开启小红旗 + 标签短名映射 + 排除闲聊标签

```json
{
  "modules": {
    "inbox": {
      "flagTrigger": true
    },
    "archive": {
      "excludeTags": ["闲聊"],
      "tagRules": {
        "项目 A 核心组": { "project": "ALPHA", "enabled": true, "includeBots": false },
        "基础平台部": { "project": "PLAT", "enabled": true, "includeBots": false }
      }
    }
  }
}
```

### 还没用飞书会话标签？改为自动同步置顶群

```json
{
  "modules": {
    "archive": {
      "includeShortcuts": true
    }
  }
}
```

### 仅在工作日白天巡检收件箱（09:00–19:30）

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

### 登记本地代码库辅助技术问题排查

```json
{
  "codebases": [
    {
      "name": "demo-service",
      "path": "/path/to/demo-service",
      "keywords": ["DEMO", "auth", "gateway"],
      "description": "核心后端服务代码库"
    }
  ]
}
```
