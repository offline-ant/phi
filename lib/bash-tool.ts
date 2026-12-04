// Core `bash` whose omitted timeout is 900 seconds instead of none; local (safety) and SSH (orchestration) bash share it.
import { createBashToolDefinition, type BashToolOptions } from "@earendil-works/pi-coding-agent";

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
