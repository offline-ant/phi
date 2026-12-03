// Core `bash` whose omitted timeout is 900 seconds instead of none.
import { createBashToolDefinition, getAgentDir, SettingsManager, type BashToolOptions, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DEFAULT_TIMEOUT_SECONDS = 900;

export function bashToolDefinition(cwd: string, options?: BashToolOptions): ReturnType<typeof createBashToolDefinition> {
  const base = createBashToolDefinition(cwd, options);
  const timeout = {
    ...base.parameters.properties.timeout,
    description: `Timeout in seconds. Optional; defaults to ${DEFAULT_TIMEOUT_SECONDS} (15 minutes).`,
  };
  return {
    ...base,
    description: `${base.description} Usually omit \`timeout\`; it defaults to ${DEFAULT_TIMEOUT_SECONDS} seconds (15 minutes). Set it explicitly when a command needs a different limit.`,
    parameters: {
      ...base.parameters,
      properties: {
        ...base.parameters.properties,
        timeout,
      },
    },
    execute(toolCallId, params, signal, onUpdate, ctx) {
      return base.execute(toolCallId, { ...params, timeout: params.timeout ?? DEFAULT_TIMEOUT_SECONDS }, signal, onUpdate, ctx);
    },
  };
}

export default function bashExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    ...bashToolDefinition(process.cwd()),
    execute(toolCallId, params, signal, onUpdate, ctx) {
      // Shell settings follow the session's cwd and trust, as Pi's own bash does.
      const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
      return bashToolDefinition(ctx.cwd, {
        shellPath: settings.getShellPath(),
        commandPrefix: settings.getShellCommandPrefix(),
      }).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}
