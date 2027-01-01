import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { AssistantConfig } from "../config/schema.js";
import {
  runStructuredGeneration,
  type CognitiveRuntime,
  type PhonePushParams,
  type SessionLaunchParams,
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

/**
 * Create the unified OpenCode V2 `CognitiveRuntime`:
 * - L1 stateless text/structured generation via `ctx.experimental.generate.text`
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
  };
}
