// Session files for workers and forks: prepared in memory with Pi's own header and path rules,
// then written whole to the machine that runs them. A running session is never rewritten.
import * as path from "node:path";
import { getAgentDir, SessionManager, type ExtensionContext, type SessionEntry, type SessionHeader } from "@earendil-works/pi-coding-agent";
import { TOOL_CONTROL_ENTRY, TOOL_SELECTION_ENTRY } from "../../lib/events.ts";
import { INTERFACE_ENTRY, type InterfaceMode, type InterfaceRecord } from "../../lib/interface.ts";
import type { Machine } from "./machine.ts";

/** Marks a session file as a worker's or a fork's, for frontends and the fork prompt section. */
export const WORKER_SESSION_ENTRY = "phi:worker-session";
export const FORK_SESSION_ENTRY = "phi:fork-session";

/** Pi's default session directory of `cwd` under `agentDir`, as Pi names it. */
export function defaultSessionDir(cwd: string, agentDir: string): string {
  return path.join(agentDir, "sessions", `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

/** Where a child of this session stores its file: this session's custom directory, else Pi's default for `cwd`. */
export async function childSessionDir(machine: Machine, cwd: string, ctx: Pick<ExtensionContext, "sessionManager">, signal?: AbortSignal): Promise<string> {
  if (machine.on === undefined) {
    // A custom directory (--session-dir and friends) holds every session; else each cwd has its own.
    const own = ctx.sessionManager.getSessionDir();
    const custom = own && path.resolve(own) !== path.resolve(defaultSessionDir(ctx.sessionManager.getCwd(), getAgentDir()));
    return custom ? own : defaultSessionDir(cwd, getAgentDir());
  }
  return defaultSessionDir(cwd, await machine.agentDir(signal));
}

export interface PreparedSession {
  sessionFile: string;
  sessionId: string;
  /** The file's complete JSONL text. */
  text: string;
}

/** A new session at `cwd`: a copy of `entries` on the branch ending at `leafId` (null: empty), plus `extra` entries. */
export function prepareSession(options: {
  cwd: string;
  sessionDir: string;
  parentSession?: string;
  entries?: readonly SessionEntry[];
  leafId?: string | null;
  extra: (session: SessionManager) => void;
}): PreparedSession {
  const allocated = SessionManager.create(options.cwd, options.sessionDir, options.parentSession ? { parentSession: options.parentSession } : undefined);
  const sessionFile = allocated.getSessionFile();
  const header = allocated.getHeader();
  if (!sessionFile || !header) throw new Error("Pi allocated no session file");
  const session = SessionManager.inMemory(options.cwd, undefined, [structuredClone(header), ...structuredClone(options.entries ?? [])]);
  if (options.entries?.length) {
    if (options.leafId === null) session.resetLeaf();
    else if (options.leafId !== undefined) session.branch(options.leafId);
  }
  options.extra(session);
  const lines: Array<SessionHeader | SessionEntry> = [session.getHeader()!, ...session.getEntries()];
  return { sessionFile, sessionId: session.getSessionId(), text: `${lines.map((line) => JSON.stringify(line)).join("\n")}\n` };
}

/** The entry before the assistant message that made this tool call: an inheriting worker continues from there. */
export function preCallLeafId(branch: readonly SessionEntry[], toolName: string, toolCallId: string): string | null {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    if (entry.message.content.some((item) => item.type === "toolCall" && item.id === toolCallId && item.name === toolName)) return entry.parentId ?? null;
  }
  throw new Error(`Could not find ${toolName} call ${toolCallId} on this branch; refusing to fork an unmatched transcript.`);
}

/**
 * The latest entry a running session has finished: never a tool call without its result,
 * an unanswered prompt or a failed reply awaiting retry.
 */
export function lastSettledEntryId(branch: readonly SessionEntry[]): string | null {
  const results = new Set<string>();
  let lastResult: string | undefined;
  for (const entry of branch.toReversed()) {
    if (entry.type === "compaction" || entry.type === "branch_summary") return entry.id;
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "toolResult") {
      results.add(message.toolCallId);
      lastResult ??= entry.id;
    } else if (message.role === "assistant") {
      const failed = message.stopReason === "error" || message.stopReason === "aborted";
      if (!failed && message.content.every((item) => item.type !== "toolCall" || results.has(item.id))) return lastResult ?? entry.id;
      results.clear();
      lastResult = undefined;
    }
  }
  return null;
}

/** Entries that hand a worker's tools to its request instead of a saved `/tools` selection, and give it its parent's interface. */
export function workerEntries(session: SessionManager, data: Record<string, unknown>, title: string, mode: InterfaceMode): void {
  session.appendCustomEntry(WORKER_SESSION_ENTRY, data);
  session.appendCustomEntry(TOOL_CONTROL_ENTRY, { owner: "worker" });
  session.appendCustomEntry(INTERFACE_ENTRY, { mode } satisfies InterfaceRecord);
  session.appendSessionInfo(title);
}

/** Entries that make a fork an ordinary session with the parent's active tools. */
export function forkEntries(session: SessionManager, data: Record<string, unknown>, tools: string[]): void {
  session.appendCustomEntry(FORK_SESSION_ENTRY, data);
  session.appendCustomEntry(TOOL_CONTROL_ENTRY, { owner: null });
  session.appendCustomEntry(TOOL_SELECTION_ENTRY, { enabledTools: tools });
}

/** The latest assistant text in a session file's JSONL tail, for a worker that ended without a result. */
export function lastAssistantText(tail: string): string | undefined {
  for (const line of tail.split("\n").toReversed()) {
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { continue; }
    if (typeof entry !== "object" || entry === null || !("message" in entry)) continue;
    const message = (entry as { message: { role?: string; content?: unknown; errorMessage?: string } }).message;
    if (message.role !== "assistant") continue;
    const text = Array.isArray(message.content)
      ? message.content.filter((block) => block?.type === "text").map((block) => block.text).join("").trim() : "";
    return text || message.errorMessage?.trim() || undefined;
  }
  return undefined;
}
