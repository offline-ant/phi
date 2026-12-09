// The `memory` prompt section: where the agent's session logs are, so it can search them.
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { remoteSpec } from "../../lib/remote.ts";

/**
 * Names the session-log folder; absent without a session file or under PI_REMOTE. It names the
 * folder, not the file, so a worker's system prompt equals its parent's and the worker's first
 * request reuses the parent's prompt cache.
 */
export default function memory(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event, ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    // Remote tools cannot read the local log.
    if (!file || remoteSpec()) return;
    event.systemPromptOptions.sections.memory = `Your sessions are logged as JSONL files in ${dirname(file)}. To find this conversation's own log, search the newest files there for a recent message of yours.`;
  });
}
