// fork-here: an independent copy of this conversation in a new hc terminal, a sibling of this one, with
// the same model, thinking and active tools. It outlives this Pi; the parent is never changed.
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { copySnapshotTree, sessionSnapshotDirectory } from "../browser/snapshot-copy.ts";
import { FORK_EVENT, type ForkRequest, type ForkResult } from "../../lib/events.ts";
import { hcTerminal, hcTerminals, type Hc } from "../../lib/hc.ts";
import { REMOTE_ENV } from "../../lib/remote.ts";
import { localMachine } from "./machine.ts";
import { modelCliArgs } from "./models.ts";
import { NESTING_ENV } from "./protocol.ts";
import { requireHc } from "./place.ts";
import { childRemoteLocation, formatRemoteLocation } from "./remote-session.ts";
import { piCommand, startTerminal } from "./runner.ts";
import { childSessionDir, FORK_SESSION_ENTRY, forkEntries, lastSettledEntryId, prepareSession, WORKER_SESSION_ENTRY } from "./session.ts";
import { validateName } from "./panels.ts";

export interface ForkInput {
  name?: string;
  folder?: string;
  prompt?: string;
}

/** `[name] [folder] [-- <prompt>]`, with shell-like quoting of name and folder. */
export function parseForkArgs(args: string): ForkInput {
  const separator = /(?:^|\s)--(?:\s|$)/.exec(args);
  const options = separator ? args.slice(0, separator.index) : args;
  const prompt = separator ? args.slice(separator.index + separator[0].length) : undefined;
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaping = false;
  let started = false;
  for (const char of options) {
    if (escaping) { current += char; escaping = false; }
    else if (char === "\\" && quote !== "'") { escaping = true; started = true; }
    else if ((char === "'" || char === '"') && quote === undefined) { quote = char; started = true; }
    else if (char === quote) quote = undefined;
    else if (/\s/.test(char) && quote === undefined) {
      if (started) tokens.push(current);
      current = "";
      started = false;
    } else { current += char; started = true; }
  }
  if (quote) throw new Error(`Unclosed ${quote} quote`);
  if (escaping) current += "\\";
  if (started) tokens.push(current);
  if (tokens.length > 2) throw new Error("Usage: /fork-here [name] [folder] [-- <prompt>]");
  if (tokens.some((token) => token.startsWith("--"))) throw new Error("Unknown fork option");
  const [name, folder] = tokens;
  if (name) validateName(name);
  return { ...name && { name }, ...folder && { folder }, ...prompt?.trim() && { prompt } };
}

/** Base of automatic fork names: the session name, else the cwd's basename, as a valid name. */
export function forkNameBase(sessionName: string | undefined, cwd: string): string {
  const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "").slice(0, 24).replace(/-+$/, "");
  return slug(sessionName ?? "") || slug(path.basename(cwd)) || "session";
}

async function forkName(hc: Hc, requested: string | undefined, base: string): Promise<string> {
  const taken = new Set((await hcTerminals(hc, { phi: "fork" })).filter((terminal) => terminal.state === "live").map((terminal) => terminal.labels["phi.name"]));
  if (requested) {
    if (taken.has(requested)) throw new Error(`A fork named '${requested}' is running.`);
    return requested;
  }
  for (let number = 1; ; number++) {
    const candidate = number === 1 ? `${base}-fork` : `${base}-fork-${number}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Start the fork: its branch ends at `branchFromId` (null: empty). */
export async function forkHere(pi: ExtensionAPI, ctx: ExtensionContext, input: ForkInput, branchFromId: string | null, signal?: AbortSignal): Promise<ForkResult & { name: string }> {
  const { hc, terminal: parent } = requireHc();
  const parentSession = ctx.sessionManager.getSessionFile();
  if (!parentSession) throw new Error("This session is not persisted; cannot fork.");
  // A fork inherits this session's SSH target; its folder is a path there.
  const remote = await childRemoteLocation(input.folder, signal);
  const cwd = remote ? ctx.cwd : await localMachine.directory(input.folder, ctx.cwd, signal);
  const name = await forkName(hc, input.name, forkNameBase(pi.getSessionName(), ctx.cwd));
  const prepared = prepareSession({
    cwd, sessionDir: await childSessionDir(localMachine, cwd, ctx, signal), parentSession,
    entries: ctx.sessionManager.getEntries(), leafId: branchFromId,
    extra: (session) => forkEntries(session, { name, parentSession, sourceCwd: ctx.cwd }, pi.getActiveTools()),
  });
  // Pi opens this prepared session as a resume, so its native fork event will not copy evidence.
  const agentDir = getAgentDir();
  await copySnapshotTree(sessionSnapshotDirectory(agentDir, ctx.sessionManager.getSessionId()),
    sessionSnapshotDirectory(agentDir, prepared.sessionId));
  await localMachine.writeText(prepared.sessionFile, prepared.text, signal);
  // A prompt is Pi's initial message: one starting like an option or @file would be read as one.
  const prompt = input.prompt?.trim() ? (/^[-@]/.test(input.prompt) ? ` ${input.prompt}` : input.prompt) : undefined;
  // A sibling, not a child: this terminal's own hc parent, and in the Herdr app a new tab in its space.
  const source = await hcTerminal(hc, parent, signal);
  const space = source?.labels["herdr.space"];
  const terminal = await startTerminal({
    hc, parent, hcParent: source?.parent ?? null, machine: localMachine, kind: "fork", name, cwd, outlive: true, rm: true,
    ...space && { extraLabels: { "herdr.space": space } },
    argv: [...piCommand(localMachine), "--session", prepared.sessionFile, ...modelCliArgs(ctx.model, pi.getThinkingLevel()), ...prompt ? [prompt] : []],
    env: {
      ...process.env[NESTING_ENV] ? { [NESTING_ENV]: process.env[NESTING_ENV] } : {},
      ...process.env.PI_CODING_AGENT_DIR ? { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR } : {},
      ...remote && { [REMOTE_ENV]: formatRemoteLocation(remote) },
    },
  });
  return { name, terminal, sessionFile: prepared.sessionFile };
}

export default function forkExtension(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event, ctx) => {
    const purpose = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "custom"
      && (entry.customType === FORK_SESSION_ENTRY || entry.customType === WORKER_SESSION_ENTRY));
    if (purpose?.type === "custom" && purpose.customType === FORK_SESSION_ENTRY) {
      event.systemPromptOptions.sections.fork = "You are running in an independent interactive fork, not the original controlling session. Continue assisting the user in this forked session.";
    }
  });

  let starting = false;
  const start = async (input: ForkInput, ctx: ExtensionContext): Promise<void> => {
    if (starting) return ctx.ui.notify("A fork is already starting.", "warning");
    starting = true;
    try {
      const branchFromId = ctx.isIdle() ? ctx.sessionManager.getLeafId() : lastSettledEntryId(ctx.sessionManager.getBranch());
      const result = await forkHere(pi, ctx, input, branchFromId);
      ctx.ui.notify(`Started ${result.name} in ${result.terminal}.`, "info");
    } catch (error) {
      ctx.ui.notify(`fork-here failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      starting = false;
    }
  };

  pi.registerCommand("fork-here", {
    description: "Open an independent copy of this conversation in a new hc terminal. Usage: /fork-here [name] [folder] [-- <prompt>]",
    handler: async (args, ctx) => {
      let input: ForkInput;
      try { input = parseForkArgs(args); }
      catch (error) { return ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
      await start(input, ctx);
    },
  });
  pi.registerShortcut("ctrl+alt+f", { description: "Open an idle fork of this conversation", handler: async (ctx) => start({}, ctx) });

  // ask's "Discuss in a fork".
  const unsubscribe = pi.events.on(FORK_EVENT, (data) => {
    const request = data as ForkRequest;
    request.result = forkHere(pi, request.ctx, { prompt: request.prompt }, request.branchFromId, request.signal)
      .then(({ terminal, sessionFile }) => ({ terminal, sessionFile }));
  });
  pi.on("session_shutdown", () => unsubscribe());
}
