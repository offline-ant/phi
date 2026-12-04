// PI_REMOTE: when it names an SSH target, the file and shell tools and `!` commands run there while Pi
// itself (providers, session, browser, codemode, workers' and panels' hc terminals) stays local.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { REMOTE_ENV } from "../../lib/remote.ts";
import { AGENTS_D_SECTION, applyRemotePrompt, loadRemoteContext, REMOTE_SECTION } from "./remote-context.ts";
import { formatRemoteLocation, sessionRemote } from "./remote-session.ts";
import { createRemoteToolDefinitions, remoteUserBashOperations } from "./remote-tools.ts";

/** Branch entry `{ target }`: the resolved target this branch last ran its tools on. */
export const REMOTE_ENTRY = "phi:remote";
const STATUS_KEY = "remote";

function recordedRemote(ctx: ExtensionContext): string | undefined {
  const entry = ctx.sessionManager.getBranch().findLast((candidate) => candidate.type === "custom" && candidate.customType === REMOTE_ENTRY);
  const target = entry?.type === "custom" ? (entry.data as { target?: unknown } | undefined)?.target : undefined;
  return typeof target === "string" ? target : undefined;
}

export default function remoteExtension(pi: ExtensionAPI): void {
  const remote = sessionRemote();

  pi.on("session_start", async (_event, ctx) => {
    const recorded = recordedRemote(ctx);
    if (!remote) {
      if (recorded) {
        ctx.ui.notify(`This session last ran its tools on ${recorded} over SSH; this process runs them locally. Restart it with ${REMOTE_ENV}=${recorded} to continue remotely.`, "warning");
      }
      return;
    }
    // grep spawns ripgrep locally even with custom operations.
    pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "grep"));
    const status = (color: "warning" | "accent" | "error", text: string) => {
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg(color, text));
    };
    status("warning", `SSH ${remote.spec} (connecting)`);
    remote.location().then((location) => {
      const label = formatRemoteLocation(location);
      status("accent", `SSH ${label}`);
      if (recordedRemote(ctx) !== label) pi.appendEntry(REMOTE_ENTRY, { target: label });
    }, (error: unknown) => {
      status("error", `SSH ${remote.spec} unavailable`);
      ctx.ui.notify(`Remote tools are unavailable: ${error instanceof Error ? error.message : String(error)}. Tools fail until the connection works; nothing runs locally instead.`, "error");
    });
  });

  if (!remote) return;

  for (const tool of createRemoteToolDefinitions(remote, process.cwd())) pi.registerTool(tool);

  pi.on("user_bash", () => ({ operations: remoteUserBashOperations(remote) }));

  pi.on("before_agent_start", async (event, ctx) => {
    const options = event.systemPromptOptions;
    try {
      const location = await remote.location(ctx.signal);
      applyRemotePrompt(options, ctx.cwd, location, await loadRemoteContext(location, ctx.signal));
    } catch (error) {
      // Never describe the local machine as the working environment.
      options.cwd = `${remote.spec} (unreachable)`;
      options.contextFiles = [];
      options.skills = [];
      delete options.sections[AGENTS_D_SECTION];
      options.sections[REMOTE_SECTION] = `Tools are configured to run on ${remote.spec} over SSH, but it is unavailable: ${error instanceof Error ? error.message : String(error)}\nTool calls fail until the connection works; nothing runs locally instead.`;
    }
  });
}
