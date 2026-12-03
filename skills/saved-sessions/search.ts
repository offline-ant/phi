#!/usr/bin/env node
// Search saved Pi conversations; prints JSON [{path, id, name, cwd, modified}], newest first.
// Usage: node search.ts [QUERY] [--all] [--session-dir DIR]
import path from "node:path";
import { parseArgs } from "node:util";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

export interface SessionMatch {
  path: string;
  id: string;
  name?: string;
  cwd: string;
  modified: Date;
}

/** Saved sessions of `cwd` (every folder with `all`) whose name, ID or message text contains `query`. */
export async function searchSessions(query: string | undefined, options: { all?: boolean; cwd: string; sessionDir?: string }): Promise<SessionMatch[]> {
  const needle = (query ?? "").toLowerCase();
  const cwd = path.resolve(options.cwd);
  const sessions = await SessionManager.listAll(options.sessionDir);
  return sessions
    .filter((row) => typeof row.id === "string" && row.id !== "" && typeof row.cwd === "string" && path.isAbsolute(row.cwd))
    .filter((row) => options.all || path.resolve(row.cwd) === cwd)
    .filter((row) => !needle || [row.name, row.id, row.allMessagesText].some((text) => text?.toLowerCase().includes(needle)))
    // Never transcripts: only what identifies a session.
    .map(({ path: file, id, name, cwd: folder, modified }) => ({ path: file, id, name, cwd: folder, modified }));
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { all: { type: "boolean" }, "session-dir": { type: "string" } },
    });
    if (positionals.length > 1) throw new Error("Usage: search.ts [QUERY] [--all] [--session-dir DIR]");
    const sessionDir = values["session-dir"] ?? (process.env.PI_CODING_AGENT_SESSION_DIR || SettingsManager.create(process.cwd()).getSessionDir());
    const matches = await searchSessions(positionals[0], { all: values.all, cwd: process.cwd(), sessionDir: sessionDir ? path.resolve(sessionDir) : undefined });
    console.log(JSON.stringify(matches));
  } catch (error) {
    console.error(`saved-sessions: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
