// The `memory` prompt section: where the agent's own full session log is, so it can search it.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { remoteSpec } from "../../lib/remote.ts";

/** Names the session log and its folder's earlier sessions; absent without a session file or under PI_REMOTE. */
export default function memory(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event, ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    // Remote tools cannot read the local log.
    if (!file || remoteSpec()) return;
    event.systemPromptOptions.sections.memory = `Your full conversation appends to ${file}; its folder also contains earlier sessions.`;
  });
}
