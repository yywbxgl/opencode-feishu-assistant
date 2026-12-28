import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import type { AssistantConfig } from "../config/schema.js";
import {
  runStructuredGeneration,
  type ClassifyParams,
  type CognitiveRuntime,
  type PhonePushParams,
  type SessionContinueParams,
  type SessionContinueResult,
  type SessionLaunchParams,
  type SessionLauncher,
  type StructuredGenerationParams,
} from "../core/cognition.js";
import type { BackgroundSessionMonitor } from "./session-monitor.js";

export function parseModelRef(
  raw?: string,
): { providerID: string; id: string; variant?: string } | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0) return undefined;
  const providerID = trimmed.slice(0, slashIdx);
  const rest = trimmed.slice(slashIdx + 1);
  const hashIdx = rest.indexOf("#");
  if (hashIdx > 0) {
    return {
      providerID,
      id: rest.slice(0, hashIdx),
      variant: rest.slice(hashIdx + 1),
    };
  }
  return { providerID, id: rest };
}

/**
 * Resolve the directory (and therefore OpenCode project) where background L2 sessions are created.
 *
 * Priority:
 * 1. Explicit `configuredDirectory` (`params.directory` or `config.runtime.sessionDirectory`, supporting `~` expansion)
 * 2. User home directory (`os.homedir()`), which maps to OpenCode's built-in default project (`~`) so
 *    background sessions stay grouped consistently instead of drifting to whichever project most recently
 *    initialized the plugin.
 * 3. `fallbackDirectory` (e.g. `ctx.location.directory`) only if home directory is unavailable.
 */
export function resolveSessionDirectory(
  configuredDirectory?: string,
  opts?: { fallbackDirectory?: string; homeDirectory?: string },
): string {
  const homeDir = (opts?.homeDirectory ?? os.homedir()).trim();
  const raw = configuredDirectory?.trim();
  if (raw) {
    if (raw === "~" && homeDir) {
      return path.resolve(homeDir);
    }
    if ((raw.startsWith("~/") || raw.startsWith("~\\")) && homeDir) {
      return path.resolve(path.join(homeDir, raw.slice(2)));
    }
    return path.resolve(raw);
  }
  if (homeDir) {
    return path.resolve(homeDir);
  }
  const fallback = opts?.fallbackDirectory?.trim();
  return fallback ? path.resolve(fallback) : process.cwd();
}

export function extractLastAssistantText(
  messages: unknown,
  afterMessageId?: string | null,
): string | null {
  if (!Array.isArray(messages)) return null;
  const stopAfterId = afterMessageId?.trim() || null;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as Record<string, unknown> | undefined;
    if (!msg) continue;
    if (stopAfterId && typeof msg.id === "string" && msg.id === stopAfterId) {
      break;
    }
    const isAssistant = msg.type === "assistant" || msg.role === "assistant";
    if (!isAssistant) continue;
    if (msg.finish === "error") continue;

    const content = msg.content;
    if (typeof content === "string" && content.trim()) {
      return content.trim();
    }
    if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const part of content) {
        if (
          part &&
          typeof part === "object" &&
          (part as Record<string, unknown>).type === "text" &&
          typeof (part as Record<string, unknown>).text === "string"
        ) {
          texts.push(String((part as Record<string, unknown>).text));
        }
      }
      const joined = texts.join("\n").trim();
      if (joined) return joined;
    }
  }
  return null;
}

/**
 * Create the unified OpenCode V2 `CognitiveRuntime`:
 * - L1 stateless text/structured generation via `ctx.experimental.generate.text`
 * - L1 fast classification via `ctx.experimental.generate.decisions` (fallback to structured text)
 * - L2 full Coding/Research sessions via `ctx.session.create` + `ctx.session.prompt`
 * - Native OpenCode Mobile App push notifications via `ctx.experimental.push`
 */
export function createOpenCodeCognitiveRuntime(
  ctx: Plugin.Context,
  opts?: {
    monitor?: BackgroundSessionMonitor;
    getConfig?: () => AssistantConfig;
  },
): CognitiveRuntime {
  const monitor = opts?.monitor;
  const getConfig = opts?.getConfig;

  const generateTextFn = async (params: { prompt: string; model?: string }) => {
    const genApi = ctx.experimental?.generate;
    if (!genApi || typeof genApi.text !== "function") {
      throw new Error("OpenCode ctx.experimental.generate.text is unavailable");
    }
    const model = parseModelRef(params.model);
    const res = await genApi.text({
      prompt: params.prompt,
      ...(model ? { model } : {}),
    });
    return { text: String(res?.text ?? "") };
  };

  const sendPhonePush = async (params: PhonePushParams): Promise<void> => {
    const cfg = getConfig?.();
    if (cfg && !cfg.runtime.mobilePush) return;
    const pushApi = ctx.experimental?.push;
    if (!pushApi || typeof pushApi.send !== "function") return;
    try {
      await pushApi.send({
        id: params.id,
        sessionID: params.sessionID,
        title: params.title,
        body: params.body,
        attention: params.attention ?? false,
      });
    } catch {
      // Non-fatal when no mobile device is registered or push is disabled on host
    }
  };

  const clearPhonePush = async (ids: string[]): Promise<void> => {
    if (ids.length === 0) return;
    const pushApi = ctx.experimental?.push;
    if (!pushApi || typeof pushApi.clear !== "function") return;
    try {
      await pushApi.clear(ids);
    } catch {
      // Non-fatal
    }
  };

  return {
    hasStatelessGeneration(): boolean {
      return Boolean(
        ctx.experimental?.generate && typeof ctx.experimental.generate.text === "function",
      );
    },

    generateText: generateTextFn,

    async generateStructured<T>(params: StructuredGenerationParams<T>): Promise<T> {
      return runStructuredGeneration(generateTextFn, params);
    },

    async classify(params: ClassifyParams): Promise<{ value: string; reason?: string }> {
      const decisionsApi = ctx.experimental?.generate?.decisions;
      const model = parseModelRef(params.model);
      if (decisionsApi && model) {
        try {
          const result = await decisionsApi({
            model,
            input: [{ type: "text", text: params.input }],
            questions: [
              {
                type: "choice",
                name: "route",
                instructions: params.instructions,
                choices: params.choices.map((c) => ({
                  value: c.value,
                  description: c.description,
                })),
              },
            ],
          });
          const first = result?.answers?.[0] as Record<string, unknown> | undefined;
          const answerVal = first?.value ?? first?.choice ?? first?.answer;
          if (typeof answerVal === "string" && params.choices.some((c) => c.value === answerVal)) {
            return { value: answerVal };
          }
        } catch {
          // Fall back cleanly to structured text classification
        }
      }

      const allowedValues = params.choices.map((c) => c.value);
      const schema = z.object({
        value: z.string().refine((v) => allowedValues.includes(v), {
          message: `value must be one of: ${allowedValues.join(", ")}`,
        }),
        reason: z.string().optional(),
      });
      const prompt = [
        params.instructions,
        "",
        "Allowed choices:",
        ...params.choices.map((c) => `- "${c.value}": ${c.description}`),
        "",
        "Input:",
        params.input,
        "",
        'Return JSON: { "value": "<one of allowed choices>", "reason": "<brief Chinese reason>" }',
      ].join("\n");

      return runStructuredGeneration(generateTextFn, {
        prompt,
        schema,
        model: params.model,
      });
    },

    sendPhonePush,
    clearPhonePush,

    async createAndPrompt(params: SessionLaunchParams): Promise<{ sessionId: string }> {
      const model = parseModelRef(params.model);
      const configuredDirectory =
        params.directory?.trim() || getConfig?.()?.runtime.sessionDirectory?.trim();
      const directory = resolveSessionDirectory(configuredDirectory, {
        fallbackDirectory: ctx.location.directory,
      });
      try {
        const created = await ctx.session.create({
          title: params.title,
          agent: params.agent,
          model: model ?? null,
          location: { directory },
        });
        monitor?.trackSession({
          sessionId: created.id,
          taskType: params.taskType ?? params.agent,
          title: params.title,
        });
        const promptText = params.promptBuilder(created.id);
        await ctx.session.prompt({
          sessionID: created.id,
          text: promptText,
        });
        if (params.phonePush) {
          await sendPhonePush({
            id: `feishu-session:${created.id}`,
            sessionID: created.id,
            title: params.phonePush.title ?? params.title,
            body: params.phonePush.body,
            attention: params.phonePush.attention ?? false,
          });
        }
        return { sessionId: created.id };
      } catch (err) {
        await monitor?.reportLaunchFailure({
          taskType: params.taskType ?? params.agent,
          title: params.title,
          error: err,
        });
        throw err;
      }
    },

    async continueSession(params: SessionContinueParams): Promise<SessionContinueResult> {
      const title = params.title ?? `[飞书对话续接] ${params.sessionId}`;
      let afterMessageId: string | null = null;
      if (typeof ctx.session?.context === "function") {
        try {
          const existing = await ctx.session.context({ sessionID: params.sessionId });
          if (Array.isArray(existing) && existing.length > 0) {
            const last = existing[existing.length - 1] as Record<string, unknown> | undefined;
            if (last && typeof last.id === "string" && last.id.trim()) {
              afterMessageId = last.id.trim();
            }
          }
        } catch {
          // Non-fatal: continue without message cursor
        }
      }
      monitor?.trackSession({
        sessionId: params.sessionId,
        taskType: params.taskType ?? "bot-chat",
        title,
      });
      await ctx.session.prompt({
        sessionID: params.sessionId,
        text: params.text,
      });
      if (params.phonePush) {
        await sendPhonePush({
          id: `feishu-session:${params.sessionId}`,
          sessionID: params.sessionId,
          title: params.phonePush.title ?? title,
          body: params.phonePush.body,
          attention: params.phonePush.attention ?? false,
        });
      }
      return { sessionId: params.sessionId, afterMessageId };
    },

    async waitForSessionResult(
      sessionId: string,
      waitOpts?: { timeoutMs?: number; afterMessageId?: string | null },
    ): Promise<{ text: string | null }> {
      const waitFn = ctx.session?.wait;
      const contextFn = ctx.session?.context;
      if (typeof waitFn !== "function" || typeof contextFn !== "function") {
        return { text: null };
      }
      const timeoutMs = waitOpts?.timeoutMs ?? 120_000;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
        timer.unref?.();
      });
      const waitPromise = waitFn({ sessionID: sessionId })
        .then(() => "done" as const)
        .catch(() => "error" as const);
      let outcome: "done" | "timeout" | "error";
      try {
        outcome = await Promise.race([waitPromise, timeoutPromise]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (outcome !== "done") {
        return { text: null };
      }
      const messages = await contextFn({ sessionID: sessionId });
      return { text: extractLastAssistantText(messages, waitOpts?.afterMessageId) };
    },
  };
}

/**
 * Backward-compatible alias that returns the same OpenCode V2 runtime as a `SessionLauncher`.
 */
export function createOpenCodeSessionLauncher(
  ctx: Plugin.Context,
  monitor?: BackgroundSessionMonitor,
): SessionLauncher {
  return createOpenCodeCognitiveRuntime(ctx, { monitor });
}
