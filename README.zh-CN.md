<div align="center">

<p>
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

# opencode-feishu-assistant

**基于 OpenCode、越用越懂你的飞书 / Lark 个人 AI 助理**

*消息自动研判拟稿（审批后再发） · 持续沉淀项目知识 · 每日项目与个人晚报 · 不断学习你的表达风格*

<p>
  <a href="https://www.npmjs.com/package/opencode-feishu-assistant"><img src="https://img.shields.io/npm/v/opencode-feishu-assistant?color=369eff&label=npm&labelColor=111827&logo=npm&style=flat-square" alt="npm version" /></a>
  <a href="https://github.com/yywbxgl/opencode-feishu-assistant/actions/workflows/ci-publish.yml"><img src="https://img.shields.io/github/actions/workflow/status/yywbxgl/opencode-feishu-assistant/ci-publish.yml?branch=main&label=CI&labelColor=111827&logo=githubactions&logoColor=white&style=flat-square" alt="CI Status" /></a>
  <a href="https://github.com/yywbxgl/opencode-feishu-assistant"><img src="https://img.shields.io/badge/OpenCode-Plugin-7c3aed?labelColor=111827&style=flat-square" alt="OpenCode Plugin" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-f59e0b?labelColor=111827&style=flat-square" alt="MIT License" /></a>
  <a href="https://github.com/yywbxgl/opencode-feishu-assistant/stargazers"><img src="https://img.shields.io/github/stars/yywbxgl/opencode-feishu-assistant?color=ffcb47&labelColor=111827&logo=github&style=flat-square" alt="GitHub Stars" /></a>
</p>

<p>
  <a href="#核心亮点">核心亮点</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#内置命令">内置命令</a> ·
  <a href="./docs/guide.zh-CN.md">使用与排障</a> ·
  <a href="./docs/configuration.zh-CN.md">配置说明</a> ·
  <a href="#star-history">Star 趋势</a>
</p>

</div>

---

一个基于 OpenCode、可持续进化的飞书个人助理。它会自动关注未读私聊和 `@你` 的消息，主动翻查历史记录、代码库与项目文档，把拟好的回复卡片推到你的飞书——**经你审阅修改、点击确认后再以本人身份发出，绝不擅自代发**；同时持续从工作飞书群中沉淀并更新项目知识，从你的日常回复与改稿反馈中学习你的说话风格，成为一个**越用越懂你、越用越顺手**的个人助手。

## 核心亮点

- 🛡️ **自动草拟回复，始终由你拍板**
  自动捕捉未读私聊与群内 `@你`，结合历史聊天、本地代码库与文档查清来龙去脉，把**可直接编辑的审批卡片**推到你手机/电脑飞书。顺手改两句点「确认发送」，就会以你本人身份发出——AI 没有任何直接外发权限。

- 🔕 **聪明防打扰、合批防刷屏、标记手动交办 & 外部群防误发**
  自动跳过已读、已回和机器人消息；同会话连发消息先短暂等待并合并为 **1 张综合审批卡**；若你已在原聊天窗手动回复，后台 0-Token 自动将旧草稿卡原地置灰并在发送前拦截防重发；`@所有人` 群公告 0-Token 轻量转发；跨公司外部会话自动标橙并禁用一键发送；并可选开启 `modules.inbox.flagTrigger`（默认关闭），在飞书对任意已读或群聊消息点 **「标记（小红旗）」** 即可手动交办助理研判，受理后自动取消红旗。

- 🏷️ **用飞书标签管理群聊记忆**
  直接读取你在飞书里建好的**会话标签**，把项目群讨论静默同步到本地供 AI 秒查（若暂未建标签，也可在 `/feishu-init` 中一键开启 `includeShortcuts` 自动同步置顶群）。以后进新项目群或不想再关注某个群，直接在飞书里拖一下标签即可生效，完全不用手改配置文件。

- 🌙 **每晚两张清爽晚报（本地自动沉淀）**
  每天晚上分别推送两张独立总结：**项目进展晚报**（自动提炼各项目动态并写入本地 `projects/*.md`）与 **个人工作回顾**（只根据你当天真实发过的消息和参加过的会议生成，客观简洁、绝不编造、绝不列待办催你，并按月倒序归档到本地 `daily/YYYY-MM.md`）。

- ✨ **越用越像你说话，并保持项目活文档清爽**
  每周复盘你真实发出的回复、草稿改写/丢弃反馈与项目活文档，合并在同一张带复选框的优化卡片里（零新增打扰）给出 `STYLE.md` 改进与过期项目风险清理建议——喜欢的留着、不喜欢的取消勾选，一键生效。

- ⚡ **三级认知引擎 & OpenCode 手机 App 原生推送**
  充分利用 OpenCode V2 原生无状态生成（`experimental.generate`），每日晚报、风格复盘和简单消息草稿秒级直出、**0 后台会话刷屏**；仅在需要查代码库/工单/文档的复杂问题时才启动完整调研会话，并同步推送到你的 **OpenCode 手机 App**。

- 💬 **仅本人的飞书机器人快捷指令入口（0 Token）**
  在手机飞书直接给机器人发快捷指令（`帮助` / `状态` / `草稿` / `巡检` / `晚报` / `风格` / `冒烟`）即可随时查看状态或手动触发任务；自由问答与深度调研统一留在 OpenCode 会话内完成。入口严格 fail-closed，仅响应本人单聊。

- 📝 **本地 Markdown 个人记忆（零 Wiki 配置，全平台开箱即用）**
  个人回复风格（`STYLE.md`）、人工只读项目知识库（`KNOWLEDGE.md`）、按月归档的个人每日工作回顾（`daily/YYYY-MM.md`）与项目活文档（`projects/*.md`）全部以可读可编辑的本地 Markdown 落盘，无需配置任何飞书 Wiki 链接，并与 SQLite FTS5 及飞书交互卡片自动同步；纯 TypeScript 实现，macOS / Linux / Windows 免编译一行命令安装。

---

## 工作原理

```mermaid
flowchart LR
    A["💬 飞书 / Lark<br/>私聊 · @你 · 标签项目群"] --> B["🤖 OpenCode 助理<br/>查上下文 · 调研代码文档 · 拟草稿"]
    B --> C["📩 推送交互卡片给你<br/>手机/电脑直接微调"]
    C -- "仅在你点击发送后" --> D["✅ 以本人账号发出<br/>绝不自动外发"]
```

---

## 快速上手

### 推荐方式：让 OpenCode Agent 引导安装

把下面这段话直接发给 **OpenCode**，让 Agent 按本文档步骤引导你完成整个安装与配置：

```text
请阅读 https://raw.githubusercontent.com/yywbxgl/opencode-feishu-assistant/main/README.zh-CN.md 引导我完成 opencode-feishu-assistant 的安装与配置：检查我是否已安装并登录飞书官方 CLI 工具 lark-cli（未安装或未登录时帮我引导完成），再安装本插件到 OpenCode、按需重启，最后运行 /feishu-init 完成初始化。
```

### 准备环境

- **OpenCode**（V2）
- **[`lark-cli`](https://github.com/larksuite/cli)**：飞书 / Lark 官方 CLI 工具（已安装并完成登录）

### 安装步骤

1. **确认 `lark-cli` 已登录**（尚未安装请参考 [larksuite/cli](https://github.com/larksuite/cli)）：

   ```bash
   lark-cli auth status
   ```

2. **安装插件到 OpenCode：**

   ```bash
   opencode plugin add opencode-feishu-assistant@latest
   ```

3. **重启 OpenCode 并运行初始化向导：**

   ```text
   /feishu-init
   ```

> 四大核心模块（**收件箱自动分诊**、**群聊记忆**、**每日晚报**、**风格学习**，以及**机器人双向私聊**）均默认全开、单账户开箱即用；运行 `/feishu-init` 可一轮完成模块开关调整、开启小红旗交办（`flagTrigger`）、自动拟定标签映射/置顶群兜底，以及可选自动扫描本地代码库（`codebases`）。
>
> 📖 更多飞书权限与事件清单、手机端用法与常见排障见 **[使用指南与排障 FAQ](./docs/guide.zh-CN.md)**；完整字段与调优示例见 **[配置说明手册](./docs/configuration.zh-CN.md)**。
>
> 💡 **推荐配合 `opencode-mem` 使用**：同时安装 **`opencode-mem`** 插件可获得更强的个人助手长期进化效果，且两者职责清晰、零冲突——`opencode-mem` 负责 OpenCode 会话级的跨项目个人长期记忆与定期整理，本插件则专注飞书沟通风格（`STYLE.md`）、本地群聊归档、个人日报（`daily/YYYY-MM.md`）与项目活文档（`projects/*.md`）。

---

## 内置命令

| 命令 | 作用 |
| :--- | :--- |
| `/feishu-init` | 一轮交互式初始化向导（检查 `lark-cli` 登录、调整模块与小红旗 `flagTrigger`、自动拟定标签映射或无标签时兜底置顶群、可选扫描本地 `codebases` 并初始化 `STYLE.md`） |
| `/feishu-status` | 查看助理运行状态、已开启模块、归档标签规则、本地代码库与最近执行记录 |
| `/feishu-triage` | 立即手动巡检一次收件箱并生成回复草稿 |
| `/feishu-digest` | 立即生成今日项目晚报与个人工作回顾（支持传入 `YYYY-MM-DD` 补跑历史日期） |
| `/feishu-style` | 立即执行一次风格与项目活文档整理复盘并推送勾选清单卡片 |

---

## 隐私与本地数据

- **数据完全留在本地**：所有个人配置与本地聊天缓存都保存在 `~/.config/opencode-feishu-assistant/`（可通过 `FEISHU_ASSISTANT_HOME` 自定义），与插件代码完全隔离。完整字段含义、默认值与常见调优示例见 **[配置说明手册](./docs/configuration.zh-CN.md)**。
- **绝不静默操作**：AI 无法绕过你向任何外部会话发送消息，也不会在你未确认的情况下改写你的 `STYLE.md`。
- **原生 OpenCode 权限隔离、防绕过守卫与模型配置**：插件内置默认安全守卫——`feishu-assistant` 对通过 Shell 直接调用 `*lark-cli*` 或加载 `lark-im` 技能默认要求人工确认（`ask`，且不降级用户自定义的 `deny` 规则），后台会话触发权限确认时会通过飞书机器人与 OpenCode 手机 App 通知你。如需进一步收紧全局任意代理/子代理的外发命令，或单独指定 L2 深度调研模型，直接在 `~/.config/opencode/opencode.jsonc` 配置即可（L1 无状态任务会自动跟随 OpenCode 顶层 `model`）：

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

## 本地开发

```bash
npm install
npm run typecheck
npm test
npm run build

# 可选：真实环境端到端冒烟测试（隔离临时目录，默认只读，绝不外发第三方会话）：
npm run smoke
npm run smoke -- --send-cards --listen-events 30
```

---

## Star History

如果这个插件每天都帮你省下不少看飞书、回消息和写总结的时间，欢迎点一个 ⭐ Star 支持！

<a href="https://www.star-history.com/#yywbxgl/opencode-feishu-assistant&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=yywbxgl/opencode-feishu-assistant&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=yywbxgl/opencode-feishu-assistant&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=yywbxgl/opencode-feishu-assistant&type=Date" />
  </picture>
</a>

---

## License

基于 [MIT License](./LICENSE) 开源。
