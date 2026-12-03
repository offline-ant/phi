// Contracts between phi's extension areas, carried on `pi.events` or in session entries.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Emitted synchronously at `agent_end`. An extension whose failed run must not ask the
 * user (a worker finishing its result) sets `claimed`, so the error prompt stays away.
 */
export const ERROR_CLAIM_EVENT = "phi:error-claim";
export interface ErrorClaim {
  claimed: boolean;
}

/** Emitted just before the error prompt's Continue sends `text` for the user. */
export const ERROR_CONTINUE_EVENT = "phi:error-continue";
export interface ErrorContinue {
  text: string;
}

/** `self_compact`'s progress, for a worker that must not finish while it hands off. */
export const SELF_COMPACT_HANDOFF_EVENT = "phi:self-compact-handoff";
export type SelfCompactHandoff =
  | { state: "pending" | "resumed"; toolCallId: string }
  | { state: "failed"; toolCallId: string; reason: string };

/** Branch entry recording the session's enabled tools; its data is `{ enabledTools }`. */
export const TOOL_SELECTION_ENTRY = "phi:tool-selection";

/**
 * Branch entry naming who controls the active tools, `{ owner: string | null }`: while the
 * latest one names an owner (such as "worker"), `/tools` neither applies nor edits a selection.
 * A fork of such a session appends `{ owner: null }` to take its tools back.
 */
export const TOOL_CONTROL_ENTRY = "phi:tool-control";
export interface ToolControl {
  owner: string | null;
}

/**
 * Asks orchestration to fork this conversation into a new hc terminal. Emitted
 * synchronously; the handler sets `result`. Without a handler `result` stays unset.
 */
export const FORK_EVENT = "phi:fork";
export interface ForkRequest {
  /** First prompt of the fork. */
  prompt: string;
  /** Entry the fork's branch ends at; null forks an empty conversation. */
  branchFromId: string | null;
  ctx: ExtensionContext;
  signal?: AbortSignal;
  result?: Promise<ForkResult>;
}
export interface ForkResult {
  /** The fork's hc terminal address, such as `t7`. */
  terminal: string;
  sessionFile: string;
}
