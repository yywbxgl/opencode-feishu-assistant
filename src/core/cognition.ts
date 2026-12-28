import type { z } from "zod";

export interface SessionLaunchParams {
  title: string;
  directory?: string;
  agent: string;
  taskType?: string;
  model?: string;
  promptBuilder: (sessionId: string) => string;
  /** Optional native push notification to the OpenCode Mobile App */
  phonePush?: {
    title?: string;
    body: string;
    attention?: boolean;
  };
}

export interface SessionContinueParams {
  sessionId: string;
  text: string;
  taskType?: string;
  title?: string;
  /** Optional native push notification to the OpenCode Mobile App */
  phonePush?: {
    title?: string;
    body: string;
    attention?: boolean;
  };
}

export interface SessionContinueResult {
  sessionId: string;
  /** Last known message ID before this follow-up prompt so result relay ignores prior turns */
  afterMessageId?: string | null;
}

export interface SessionLauncher {
  createAndPrompt(params: SessionLaunchParams): Promise<{ sessionId: string }>;
}

export interface StructuredGenerationParams<T> {
  prompt: string;
  schema: z.ZodType<T>;
  model?: string;
  /** Retry once with explicit validation feedback when JSON parsing or schema check fails */
  repairOnFailure?: boolean;
}

export interface ClassifyChoice {
  value: string;
  description: string;
}

export interface ClassifyParams {
  input: string;
  instructions: string;
  choices: ClassifyChoice[];
  model?: string;
}

export interface PhonePushParams {
  id: string;
  sessionID: string;
  title?: string;
  body: string;
  attention?: boolean;
}

/**
 * Unified 3-tier OpenCode V2 cognitive bridge:
 * - L1 Stateless generation (`generateText` / `generateStructured` / `classify`):
 *   Zero sessions created, zero mobile app clutter, reuses OpenCode's configured Copilot/GPT models.
 * - L2 Full Coding/Research Agent (`createAndPrompt` + `waitForSessionResult`):
 *   Full OpenCode session with local codebase, skills, MCPs, and native Mobile App sync.
 * - Native Phone Push (`sendPhonePush` / `clearPhonePush`):
 *   Direct OpenCode Mobile App notifications that open the exact session on tap.
 */
export interface CognitiveRuntime extends SessionLauncher {
  hasStatelessGeneration(): boolean;
  generateText(params: { prompt: string; model?: string }): Promise<{ text: string }>;
  generateStructured<T>(params: StructuredGenerationParams<T>): Promise<T>;
  classify(params: ClassifyParams): Promise<{ value: string; reason?: string }>;
  sendPhonePush(params: PhonePushParams): Promise<void>;
  clearPhonePush(ids: string[]): Promise<void>;
  continueSession?(params: SessionContinueParams): Promise<SessionContinueResult>;
  waitForSessionResult?(
    sessionId: string,
    opts?: { timeoutMs?: number; afterMessageId?: string | null },
  ): Promise<{ text: string | null }>;
}

/**
 * Wrap untrusted external data inside explicit XML boundary tags and escape any
 * matching opening/closing tags inside the payload to defend against prompt injection.
 */
export function wrapUntrustedData(tag: string, payload: string): string {
  const escaped = payload.replace(
    new RegExp(`</?${tag}>`, "gi"),
    (match) => match.replace("<", "&lt;").replace(">", "&gt;"),
  );
  return `<${tag}>\n${escaped}\n</${tag}>`;
}

/**
 * Extract the first valid JSON object or array from an LLM response (handles ```json fences and prose wrappers).
 */
export function extractJsonFromText(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Empty response from stateless model generation");
  }

  // 1. Direct parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }

  // 2. Markdown fenced block ```json ... ``` or ``` ... ```
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of trimmed.matchAll(fenceRegex)) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // try next fence
    }
  }

  // 3. Balanced top-level { ... } or [ ... ] scan across all candidate openings
  // (skips prose brackets like "[摘要]" that aren't valid JSON)
  for (let startIdx = 0; startIdx < trimmed.length; startIdx += 1) {
    const openChar = trimmed[startIdx];
    if (openChar !== "{" && openChar !== "[") continue;
    const closeChar = openChar === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIdx; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === openChar) {
        depth += 1;
      } else if (ch === closeChar) {
        depth -= 1;
        if (depth === 0) {
          const slice = trimmed.slice(startIdx, i + 1);
          try {
            return JSON.parse(slice);
          } catch {
            break;
          }
        }
      }
    }
  }

  throw new Error(`Could not extract valid JSON from model output: ${trimmed.slice(0, 200)}`);
}

/**
 * Helper to implement `generateStructured` on top of any `generateText` primitive,
 * with automatic 1-shot schema repair on parse/validation errors.
 */
export async function runStructuredGeneration<T>(
  generateText: (params: { prompt: string; model?: string }) => Promise<{ text: string }>,
  params: StructuredGenerationParams<T>,
): Promise<T> {
  const strictPrompt = [
    params.prompt.trim(),
    "",
    "IMPORTANT OUTPUT REQUIREMENT: Return ONLY a single valid JSON object (no markdown commentary before or after).",
  ].join("\n");

  const first = await generateText({ prompt: strictPrompt, model: params.model });
  try {
    const parsed = extractJsonFromText(first.text);
    return params.schema.parse(parsed);
  } catch (err) {
    if (params.repairOnFailure === false) {
      throw err;
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    const repairPrompt = [
      strictPrompt,
      "",
      "Your previous output failed JSON/schema validation:",
      `Error: ${errMsg}`,
      "Previous output:",
      first.text.slice(0, 4000),
      "",
      "Fix the error and output ONLY the corrected valid JSON object.",
    ].join("\n");
    const second = await generateText({ prompt: repairPrompt, model: params.model });
    const parsed = extractJsonFromText(second.text);
    return params.schema.parse(parsed);
  }
}

/**
 * Wrap a legacy `SessionLauncher` (without stateless generation) into a `CognitiveRuntime`.
 */
export function wrapLegacyLauncher(launcher: SessionLauncher): CognitiveRuntime {
  return {
    hasStatelessGeneration: () => false,
    async generateText() {
      throw new Error("Stateless generation is not available on legacy SessionLauncher");
    },
    async generateStructured() {
      throw new Error("Stateless structured generation is not available on legacy SessionLauncher");
    },
    async classify() {
      throw new Error("Stateless classification is not available on legacy SessionLauncher");
    },
    async sendPhonePush() {
      // no-op
    },
    async clearPhonePush() {
      // no-op
    },
    createAndPrompt: (params) => launcher.createAndPrompt(params),
  };
}
