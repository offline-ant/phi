// The model-issued call behind each tool call, also for calls nested in codemode scripts.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** A tool call in an assistant message: the anchor of transcript positions such as fork points. */
export interface ToolOrigin {
  toolName: string;
  toolCallId: string;
}

/**
 * Follows Pi's parent links of nested calls back to the model-issued call. Nested calls have no
 * transcript entry, so tools that anchor work in the transcript use their origin instead.
 */
export function trackToolOrigins(pi: ExtensionAPI): (toolCallId: string) => ToolOrigin | undefined {
  const origins = new Map<string, ToolOrigin>();
  pi.on("tool_call", (event) => {
    const origin = event.parentToolCallId === undefined
      ? { toolName: event.toolName, toolCallId: event.toolCallId }
      : origins.get(event.parentToolCallId);
    if (origin) origins.set(event.toolCallId, origin);
  });
  pi.on("tool_execution_end", (event) => { origins.delete(event.toolCallId); });
  pi.on("agent_end", () => { origins.clear(); });
  return (toolCallId) => origins.get(toolCallId);
}
