// Pi's bash with a default timeout and optional host-wide heavy slots, local or over SSH.
import { createBashToolDefinition, type BashToolDetails, type BashToolOptions, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { heavyOperations } from "./bash-exec.ts";
import { heavyStatus } from "./heavy-status.ts";

export const DEFAULT_TIMEOUT_SECONDS = 900;

export function bashToolDefinition(cwd: string, options: BashToolOptions = {}, destination?: string) {
  const base = createBashToolDefinition(cwd, options);
  const parameters = Type.Object({
    ...base.parameters.properties,
    timeout: Type.Optional(Type.Number({ description: `Seconds. Default: ${DEFAULT_TIMEOUT_SECONDS} (15 minutes).` })),
    heavy: Type.Optional(Type.Boolean({ description: "Wait for one of the execution host's heavy slots (one per 16 cores). Queue time does not count toward the timeout. Run only the expensive command, in the foreground; for a job you follow with wait, use panel_start({heavy: true})." })),
  });
  const tool: ToolDefinition<typeof parameters, BashToolDetails | undefined> = {
    ...base,
    description: `${base.description} Set \`heavy: true\` for commands likely to load CPU or disk for over 30 seconds, such as builds, test suites or large scans.`,
    parameters,
    async execute(toolCallId, { command, timeout = DEFAULT_TIMEOUT_SECONDS, heavy }, signal, onUpdate, ctx) {
      const args = { command, timeout };
      if (!heavy) return base.execute(toolCallId, args, signal, onUpdate, ctx);
      if (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2_147_483_647) throw new Error("Invalid timeout");
      const key = `heavy-lock:${toolCallId}`;
      const clear = () => { if (ctx.hasUI) ctx.ui.setStatus(key, undefined); };
      const status = heavyStatus(command, destination);
      try {
        const operations = heavyOperations(options, () => {
          clear();
          status?.acquired();
        });
        const locked = createBashToolDefinition(cwd, { ...options, operations });
        if (ctx.hasUI) ctx.ui.setStatus(key, "Waiting for a heavy slot");
        return await locked.execute(toolCallId, args, signal, onUpdate, ctx);
      } finally {
        status?.finish();
        clear();
      }
    },
  };
  return tool;
}
