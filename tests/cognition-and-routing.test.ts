import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ConfigStore } from "../src/config/store.js";
import {
  extractJsonFromText,
  runStructuredGeneration,
  type CognitiveRuntime,
} from "../src/core/cognition.js";
import type { LarkCliClient } from "../src/core/lark-client.js";
import { MemoryFiles } from "../src/core/memory-files.js";
import { AssistantStorage } from "../src/core/storage.js";
import { ArchiveService } from "../src/modules/archive/service.js";
import { DailyDigestService } from "../src/modules/daily-digest/service.js";
import { InboxService } from "../src/modules/inbox/service.js";
import { StyleReviewService } from "../src/modules/style-review/service.js";

const tmpDirs: string[] = [];
function makeTmpHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-cognition-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CognitiveRuntime L1 stateless & 3-tier routing", () => {
  it("extracts JSON from fenced markdown and repairs invalid schema output once", async () => {
    expect(extractJsonFromText("Here you go:\n```json\n{\"ok\":true,\"n\":2}\n```")).toEqual({
      ok: true,
      n: 2,
    });
    // Skips non-JSON prose brackets like "[摘要]" before the real JSON object
    expect(
      extractJsonFromText('好的，[摘要] 如下：\n{"decision":"skip","reason":"纯收到"}'),
    ).toEqual({
      decision: "skip",
      reason: "纯收到",
    });

    const calls: string[] = [];
    const generateText = vi.fn(async ({ prompt }: { prompt: string }) => {
      calls.push(prompt);
      if (calls.length === 1) {
        return { text: '{"count":"not-a-number"}' };
      }
      return { text: '{"count":42}' };
    });

    const result = await runStructuredGeneration(generateText, {
      prompt: "Return count",
      schema: z.object({ count: z.number() }),
    });
    expect(result).toEqual({ count: 42 });
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("routes inbox messages across L1 skip, L1 quick_reply (0 sessions), and L2 deep_research + phonePush", async () => {
    const home = makeTmpHome();
    const configStore = new ConfigStore(home);
    configStore.update((cfg) => {
      cfg.runtime.mobilePush = true;
    });
    const storage = new AssistantStorage(configStore.paths.dbPath);

    const sentCards: Array<Record<string, unknown>> = [];
    const mockLark = {
      getSelfIdentity: vi.fn(async () => ({
        openId: "ou_me",
        name: "Me",
        botAvailable: true,
      })),
      searchMessages: vi.fn(async ({ chatType }: { chatType?: string }) => {
        if (chatType !== "p2p") return [];
        const oneMinAgo = new Date(Date.now() - 60_000).toISOString();
        return [
          {
            message_id: "om_ack",
            chat_id: "oc_1",
            chat_type: "p2p",
            chat_name: "Alice",
            sender: { id: "ou_alice", name: "Alice", sender_type: "user" },
            content: "好的收到，谢谢！",
            create_time: oneMinAgo,
          },
          {
            message_id: "om_quick",
            chat_id: "oc_2",
            chat_type: "p2p",
            chat_name: "Bob",
            sender: { id: "ou_bob", name: "Bob", sender_type: "user" },
            content: "明天下午两点开会方便吗？",
            create_time: oneMinAgo,
          },
          {
            message_id: "om_deep",
            chat_id: "oc_3",
            chat_type: "p2p",
            chat_name: "Charlie",
            sender: { id: "ou_charlie", name: "Charlie", sender_type: "user" },
            content: "DoIP 诊断报 0x78 超时，麻烦查下仓库源码原因",
            create_time: oneMinAgo,
          },
        ];
      }),
      getMessagesReadStatus: vi.fn(async () => ({})),
      listChatMessages: vi.fn(async () => []),
      listThreadMessages: vi.fn(async () => []),
      isExternalChat: vi.fn(async () => false),
      sendCardAsBot: vi.fn(async ({ card }: { card: Record<string, unknown> }) => {
        sentCards.push(card);
        return { message_id: `om_card_${sentCards.length}` };
      }),
    } as unknown as LarkCliClient;

    const spawnedSessions: Array<Record<string, unknown>> = [];
    const mockCognition: CognitiveRuntime = {
      hasStatelessGeneration: () => true,
      generateText: vi.fn(async () => ({ text: "{}" })),
      generateStructured: vi.fn(async ({ prompt, schema }) => {
        if (prompt.includes("好的收到")) {
          return schema.parse({ decision: "skip", reason: "纯寒暄已闭环" });
        }
        if (prompt.includes("明天下午两点")) {
          return schema.parse({
            decision: "quick_reply",
            reason: "常规日程确认",
            analysis: "Bob 询问明天下午 2 点开会是否方便",
            replyText: "方便，明天下午两点可以。",
          });
        }
        return schema.parse({
          decision: "deep_research",
          reason: "需查阅本地代码仓库定位 DoIP 0x78 超时",
        });
      }),
      classify: vi.fn(async () => ({ value: "deep_research" })),
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
      createAndPrompt: vi.fn(async (params) => {
        spawnedSessions.push(params as unknown as Record<string, unknown>);
        return { sessionId: "ses_deep_1" };
      }),
    };

    const inbox = new InboxService(storage, mockLark, configStore);
    const res = await inbox.runPollCycle(mockCognition);

    expect(res.skippedByL1).toBe(1);
    expect(res.quickDrafted).toBe(1);
    expect(res.sessionId).toBe("ses_deep_1");
    // Quick reply card was pushed immediately with zero session!
    expect(sentCards).toHaveLength(1);
    // Only the 1 deep_research message escalated to L2 with mobile push!
    expect(spawnedSessions).toHaveLength(1);
    expect(spawnedSessions[0]!.phonePush).toBeDefined();
    expect(String((spawnedSessions[0]!.promptBuilder as (id: string) => string)("ses_deep_1"))).toContain(
      "DoIP",
    );
    expect(String((spawnedSessions[0]!.promptBuilder as (id: string) => string)("ses_deep_1"))).not.toContain(
      "明天下午两点",
    );

    storage.close();
  });

  it("runs dual-track DailyDigest via L1 stateless generation with ZERO OpenCode sessions and writes projects/*.md", async () => {
    const home = makeTmpHome();
    const configStore = new ConfigStore(home);
    configStore.update((cfg) => {
      cfg.modules.archive.enabled = false;
      cfg.modules.dailyDigest.enabled = true;
      cfg.modules.dailyDigest.projectBrief.enabled = true;
      cfg.modules.dailyDigest.personalRecap.enabled = true;
    });
    const storage = new AssistantStorage(configStore.paths.dbPath);
    const mem = new MemoryFiles(configStore.paths);

    // Seed an archived project message
    storage.upsertArchiveMessages([
      {
        messageId: "om_proj_1",
        chatId: "oc_proj",
        chatName: "ALPHA 诊断组",
        project: "ALPHA",
        senderId: "ou_dev",
        senderName: "Dev",
        senderType: "user",
        msgType: "text",
        content: "已完成 DoIP 超时修复并合入主线",
        threadId: "",
        createTime: new Date().toISOString(),
        createTimeMs: Date.now(),
        appLink: "",
        isNoise: false,
      },
    ]);
    storage.updateChatSyncCursor({
      chatId: "oc_proj",
      chatName: "ALPHA 诊断组",
      project: "ALPHA",
      lastMessageTime: new Date().toISOString(),
      lastMessageTimeMs: Date.now(),
    });

    const pushedCards: Array<Record<string, unknown>> = [];
    const mockLark = {
      getSelfIdentity: vi.fn(async () => ({ openId: "ou_me", name: "Me", botAvailable: true })),
      searchMessages: vi.fn(async () => [
        {
          message_id: "om_sent_1",
          chat_id: "oc_proj",
          chat_type: "group",
          chat_name: "ALPHA 诊断组",
          sender: { id: "ou_me", name: "Me", sender_type: "user" },
          content: "今天完成了 DoIP 超时问题代码评审",
          create_time: new Date().toISOString(),
        },
      ]),
      mgetMessages: vi.fn(async () => []),
      listChatMessages: vi.fn(async () => []),
      searchMeetings: vi.fn(async () => []),
      sendCardAsBot: vi.fn(async ({ card }: { card: Record<string, unknown> }) => {
        pushedCards.push(card);
        return { message_id: `om_digest_${pushedCards.length}` };
      }),
    } as unknown as LarkCliClient;

    const createSessionSpy = vi.fn(async () => ({ sessionId: "should_not_run" }));
    const mockCognition: CognitiveRuntime = {
      hasStatelessGeneration: () => true,
      generateText: vi.fn(async () => ({ text: "{}" })),
      generateStructured: vi.fn(async ({ prompt, schema }) => {
        if (prompt.includes("项目进展晚报蒸馏")) {
          return schema.parse({
            patch: {
              currentBaseline: "DoIP 超时修复已合入主线",
              addRecentUpdates: [{ date: "2026-12-27", summary: "合入 DoIP 超时修复" }],
            },
            items: [
              { text: "DoIP 超时修复已合入主线", highlighted: true },
            ],
          });
        }
        return schema.parse({
          items: [
            { topic: "DoIP 代码评审", detail: "完成 ALPHA 诊断组 DoIP 超时修复代码评审并同步结论" },
          ],
        });
      }),
      classify: vi.fn(async () => ({ value: "ok" })),
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
      createAndPrompt: createSessionSpy,
    };

    const archive = new ArchiveService(storage, mockLark, configStore);
    const digest = new DailyDigestService(storage, mockLark, configStore, archive, {
      memoryFiles: mem,
    });
    const res = await digest.runDailyDigestCycle(mockCognition, { dateLabel: "2026-12-27" });

    expect(res.sessionId).toBeNull();
    expect(createSessionSpy).not.toHaveBeenCalled();
    expect(pushedCards).toHaveLength(2); // Card 1 (Project Brief) + Card 2 (Personal Recap)
    expect(fs.existsSync(path.join(configStore.paths.projectsDir, "ALPHA.md"))).toBe(true);
    expect(fs.existsSync(path.join(configStore.paths.projectsDir, "INDEX.md"))).toBe(true);

    storage.close();
  });

  it("runs weekly StyleReview via L1 stateless generation (0 sessions) and syncs STYLE.md on apply", async () => {
    const home = makeTmpHome();
    const configStore = new ConfigStore(home);
    configStore.update((cfg) => {
      cfg.modules.styleReview.enabled = true;
    });
    const storage = new AssistantStorage(configStore.paths.dbPath);
    const mem = new MemoryFiles(configStore.paths);

    const mockLark = {
      getSelfIdentity: vi.fn(async () => ({ openId: "ou_me", name: "Me", botAvailable: true })),
      searchMessages: vi.fn(async () => [
        {
          message_id: "om_s1",
          chat_id: "oc_1",
          chat_type: "group",
          chat_name: "诊断组",
          content: "UDS 0x22 读取 DID 正常，已合入",
          create_time: new Date().toISOString(),
        },
      ]),
      sendCardAsBot: vi.fn(async () => ({ message_id: "om_style_card" })),
    } as unknown as LarkCliClient;

    const createSessionSpy = vi.fn(async () => ({ sessionId: "should_not_run" }));
    const mockCognition: CognitiveRuntime = {
      hasStatelessGeneration: () => true,
      generateText: vi.fn(async () => ({ text: "{}" })),
      generateStructured: vi.fn(async ({ schema }) =>
        schema.parse({
          summary: "新增高频诊断术语 UDS",
          changes: [
            {
              id: "chg_1",
              type: "glossary_upsert",
              key: "UDS",
              value: "Unified Diagnostic Services 统一诊断服务",
              description: "补充常用术语 UDS",
            },
          ],
        }),
      ),
      classify: vi.fn(async () => ({ value: "ok" })),
      sendPhonePush: vi.fn(async () => {}),
      clearPhonePush: vi.fn(async () => {}),
      createAndPrompt: createSessionSpy,
    };

    const style = new StyleReviewService(storage, mockLark, configStore, { memoryFiles: mem });
    const res = await style.runStyleReviewCycle(mockCognition, { minEffectiveMessages: 1 });

    expect(res.sessionId).toBeNull();
    expect(createSessionSpy).not.toHaveBeenCalled();
    expect(res.summary).toContain("pushed stateless style proposal");

    const match = res.summary.match(/(stp_[a-z0-9]+)/i);
    expect(match).not.toBeNull();
    style.applyProposal(match![1]!, ["chg_1"]);

    // Verify STYLE.md is updated on disk!
    const styleMd = fs.readFileSync(configStore.paths.stylePath, "utf8");
    expect(styleMd).toContain("UDS");
    expect(styleMd).toContain("Unified Diagnostic Services");

    storage.close();
  });
});
