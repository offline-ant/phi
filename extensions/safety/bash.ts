// Core `bash` whose omitted timeout is 900 seconds instead of none.
import { getAgentDir, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bashToolDefinition } from "../../lib/bash-tool.ts";
import { remoteSpec } from "../../lib/remote.ts";

export default function bashExtension(pi: ExtensionAPI): void {
  // Under PI_REMOTE, bash runs over SSH (orchestration/remote.ts).
  if (remoteSpec()) return;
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
