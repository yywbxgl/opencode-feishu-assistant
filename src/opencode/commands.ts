import type { Plugin } from "@opencode/plugin";
import type { AssistantRuntime } from "../core/coordinator.js";

export async function registerFeishuCommands(
  ctx: Plugin.Context,
  runtime: AssistantRuntime,
): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "feishu-init",
      description: "Guided onboarding wizard for opencode-feishu-assistant (checks lark-cli, discovers Feishu Feed Tags, and configures modules).",
      execute: async ({ sessionID, prompt, delivery }) => {
        const text = [
          "请引导我完成 `opencode-feishu-assistant` 飞书助理插件的初始化配置：",
          "1. 调用 `feishu.get_status` 检查当前配置文件路径、`lark-cli` 登录状态以及各模块开关。",
          "2. 调用 `feishu.list_feed_tags` 展示我飞书里现有的「会话标签（Feed Groups）」及各标签下的群聊清单。",
          "3. 简明询问我（一次性问清、不啰嗦）：",
          "   - 先明确告知我：四大核心模块均默认全开——①收件箱自动分诊+卡片审批、②群聊本地归档检索、③每日双轨晚报（项目活文档+个人工作回顾）、④每周回复风格自进化（机器人双向私聊亦默认开启）；询问我是否需要**关闭**其中某几个模块？（若不关闭则保持默认全开）",
          "   - 群聊归档（若保留开启）：默认按我飞书里的会话标签自动同步（可选是否同时纳入置顶群），是否需要排除某些标签/群或给某些标签设置短项目名？",
          "   - （可选）常用本地代码库路径（如 git 仓库目录）供收到技术问题或 PR 评审（如 GitHub/Gerrit）时辅助查阅。",
          "4. 待我回复确认后，调用 `feishu.update_config` 保存配置并立即重新加载定时任务。",
          prompt.text ? `\n补充说明：${prompt.text}` : "",
        ]
          .filter(Boolean)
          .join("\n");

        await ctx.session.prompt({ ...prompt, sessionID, text, delivery });
      },
    });

    editor.add({
      name: "feishu-status",
      description: "Inspect Feishu assistant health: leader status, lark-cli auth, enabled modules, scheduler runs, and SQLite stats.",
      execute: async ({ sessionID, prompt, delivery }) => {
        const text =
          "请调用 `feishu.get_status` 并用简洁的中文表格向我汇报当前飞书助理的运行状态（Leader 状态、lark-cli 身份、4 大模块开关、定时任务最近运行记录、数据库统计与潜在异常）。";
        await ctx.session.prompt({ ...prompt, sessionID, text, delivery });
      },
    });

    editor.add({
      name: "feishu-triage",
      description: "Manually run one Feishu inbox poll & triage cycle right now (optional lookback minutes argument).",
      execute: async ({ sessionID, prompt, delivery }) => {
        const extra = prompt.text.trim();
        const text = [
          "请立即手动触发一次飞书收件箱巡检：",
          extra
            ? `调用 \`feishu.run_job\`（\`job_id: "inbox-poll"\`），参考用户补充参数：${extra}`
            : "调用 `feishu.run_job`（`job_id: \"inbox-poll\"`）执行巡检，并简短汇报结果（如新推的 `@所有人` 通知卡数量或已派发的分诊会话 ID）。",
        ].join("\n");
        await ctx.session.prompt({ ...prompt, sessionID, text, delivery });
      },
    });

    editor.add({
      name: "feishu-digest",
      description: "Manually run the dual-track daily digest (project briefs Card 2.0 + personal daily work recap Markdown).",
      execute: async ({ sessionID, prompt, delivery }) => {
        const dateHint = prompt.text.trim();
        const text = [
          "请立即执行一次每日双轨晚报（项目进展晚报 Card 2.0 + 个人工作回顾 Markdown 分 2 张独立推送）：",
          dateHint
            ? `调用 \`feishu.run_job\`（\`job_id: "daily-digest"\`，\`date_label: "${dateHint}"\`），并汇报触发状态与结果。`
            : "调用 `feishu.run_job`（`job_id: \"daily-digest\"`），并简短汇报触发状态与结果。",
        ].join("\n");
        await ctx.session.prompt({ ...prompt, sessionID, text, delivery });
      },
    });

    editor.add({
      name: "feishu-style",
      description: "Manually trigger a style self-evolution review and push a Feishu interactive proposal card.",
      execute: async ({ sessionID, prompt, delivery }) => {
        const text =
          "请调用 `feishu.run_job`（`job_id: \"style-review\"`）执行一次回复风格自进化复盘，并简短汇报样本统计与触发结果。";
        await ctx.session.prompt({ ...prompt, sessionID, text, delivery });
      },
    });

    editor.add({
      name: "feishu-smoke",
      description: "Run an isolated end-to-end smoke test (default includes owner-only Dry-Run smoke cards + live callback verification).",
      execute: async ({ sessionID, prompt, delivery }) => {
        const extra = prompt.text.trim();
        const noCards = /(?:--no-cards|no-cards|只读|不发卡)/i.test(extra);
        const dateMatch = extra.match(/\b(\d{4}-\d{2}-\d{2})\b/);
        const argsDesc = [
          `send_cards: ${!noCards}`,
          ...(dateMatch ? [`date_label: "${dateMatch[1]}"`] : []),
        ].join(", ");
        const text = [
          `请调用 \`feishu.run_smoke\`（参数：{ ${argsDesc} }）执行一次全链路端到端冒烟自检，并用简洁的中文表格汇报每一步结果（PASS/WARN/FAIL 及耗时）。`,
          !noCards
            ? "若推送了 `[Smoke Test]` 演练卡片，请在总结里提醒我可以直接在飞书点击卡片按钮验证实时回调（Dry-Run 绝不外发、不改配置）。"
            : "",
        ]
          .filter(Boolean)
          .join("\n");
        await ctx.session.prompt({ ...prompt, sessionID, text, delivery });
      },
    });
  });

  runtime.logger.debug("Registered OpenCode V2 slash commands");
}
