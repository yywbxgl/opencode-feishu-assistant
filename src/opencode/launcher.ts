import type { Plugin } from "@opencode/plugin";
import type { SessionLauncher } from "../modules/inbox/service.js";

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

export function createOpenCodeSessionLauncher(ctx: Plugin.Context): SessionLauncher {
  return {
    async createAndPrompt(params) {
      const model = parseModelRef(params.model);
      const directory = params.directory?.trim() || ctx.location.directory;
      const created = await ctx.session.create({
        title: params.title,
        agent: params.agent,
        model: model ?? null,
        location: { directory },
      });
      const promptText = params.promptBuilder(created.id);
      await ctx.session.prompt({
        sessionID: created.id,
        text: promptText,
      });
      return { sessionId: created.id };
    },
  };
}
