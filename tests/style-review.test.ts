import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { CardActionRouter } from "../src/core/card-router.js";
import { LarkCliClient, type LarkCommandRunner } from "../src/core/lark-client.js";
import { MemoryFiles } from "../src/core/memory-files.js";
import { AssistantStorage } from "../src/core/storage.js";
import {
  extractCandidateGlossaryTerms,
  StyleReviewService,
} from "../src/modules/style-review/service.js";

describe("StyleReview module (sampling + one-click Feishu card apply closure)", () => {
  const tempDirs: string[] = [];
  const stores: AssistantStorage[] = [];

  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("extracts frequent new acronyms not yet in glossary", () => {
    const terms = extractCandidateGlossaryTerms(
      ["今天排查了 SOMEIP 路由", "SOMEIP 订阅超时，顺便看了下 UDS 和 SOMEIP"],
      { UDS: "Unified Diagnostic Services" },
    );
    expect(terms).toEqual([{ term: "SOMEIP", count: 3 }]);
  });

  it("applies style proposal directly into STYLE.md when user clicks Feishu card button", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-style-"));
    tempDirs.push(dir);
    const cfgStore = new ConfigStore(dir);
    const storage = new AssistantStorage(cfgStore.paths.dbPath);
    stores.push(storage);

    const runner = vi.fn<LarkCommandRunner>(async (_exe, args) => {
      if (args[0] === "auth") {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            appId: "cli_1",
            identities: { user: { available: true, openId: "ou_me", userName: "Me" }, bot: { available: true } },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: '{"ok":true,"data":{"message_id":"om_style_card"}}', stderr: "", timedOut: false };
    });

    const lark = new LarkCliClient({ cliPath: "/bin/echo" }, { runner });
    const styleReview = new StyleReviewService(storage, lark, cfgStore);
    const router = new CardActionRouter(storage, lark, { selfOpenId: "ou_me" });
    styleReview.registerCardHandlers(router);

    const { proposal } = await styleReview.saveAndPushProposal({
      summary: "新增 SOMEIP 术语与联系人偏好",
      changes: [
        {
          id: "chg_1",
          type: "glossary_upsert",
          key: "SOMEIP",
          value: "车载以太网面向服务通信协议",
          description: "补充 SOMEIP 缩写定义",
        },
        {
          id: "chg_2",
          type: "contact_preference_upsert",
          key: "张三",
          value: "技术排查直接给结论和 Gerrit 链接",
          description: "记录与张三的沟通偏好",
        },
        {
          id: "chg_3",
          type: "max_reply_sentences_update",
          value: 4,
          description: "将默认最大回复句数微调为 4 句",
        },
      ],
    });

    const callbackRes = await router.handleRawEvent({
      event_id: "evt_style_apply_1",
      operator_id: "ou_me",
      token: "tok_style",
      action_name: `style_apply__${proposal.proposalId}`,
      form_value: JSON.stringify({ chg_1: true, chg_2: false, chg_3: true }),
    });

    expect(callbackRes.ok).toBe(true);
    const resolvedProposal = storage.getStyleProposal(proposal.proposalId);
    expect(resolvedProposal?.status).toBe("applied");
    expect(JSON.parse(resolvedProposal?.statsJson ?? "{}").appliedChangeIds).toEqual([
      "chg_1",
      "chg_3",
    ]);
    const updatedCardJson = JSON.stringify(callbackRes.updatedCard);
    expect(updatedCardJson).toContain("✅ **[术语] SOMEIP**");
    expect(updatedCardJson).toContain("⏭️ <font color='grey'>[联系人偏好] 张三（未勾选跳过）</font>");
    expect(updatedCardJson).toContain("采纳 2/3 项");

    const updatedStyle = new MemoryFiles(cfgStore.paths).loadStyleProfile();
    expect(updatedStyle.glossary.SOMEIP).toBe("车载以太网面向服务通信协议");
    // chg_2 was unchecked -> MUST NOT be written
    expect(updatedStyle.contactPreferences["张三"]).toBeUndefined();
    expect(updatedStyle.maxReplySentences).toBe(4);
    expect(fs.existsSync(cfgStore.paths.configPath)).toBe(false);
  });
});
