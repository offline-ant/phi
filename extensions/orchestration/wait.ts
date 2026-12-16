// wait: the replacement for sleep. Follows a panel's capture log (match, prompt, exit), a local file
// (match), a local process (exit) or a background worker (its result). The user can release a wait.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { truncateTail, type AgentToolUpdateCallback, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { BackgroundWorkers } from "./background.ts";
import { localMachine } from "./machine.ts";
import { commandOutput, lastPromptMark, logSize, outputSince, promptReporting, scanOutput, type Log, type ScanOutcome } from "./panel-output.ts";
import { agentTurnEnded, panelState, requirePanel, saveCursor, validateName, type Panel } from "./panels.ts";
import { requireHc } from "./place.ts";
import type { Release, ReleaseReason, Releases } from "./release.ts";
import { renderCall } from "./render.ts";

const POLL_MS = 500;
const STATE_POLL_MS = 2000;
const PROGRESS_MS = 5000;
const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;

type Outcome = ScanOutcome | { kind: "idle"; status?: number } | { kind: "turn"; state: string } | { kind: "exited"; status?: number }
  | { kind: "finished" } | { kind: "released"; reason: ReleaseReason } | { kind: "timeout" };

export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
  return minutes ? `${minutes}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
}

function describe(outcome: Outcome): string {
  switch (outcome.kind) {
    case "matched": return "Matched";
    case "prompt": return `Back at the prompt${outcome.status !== undefined ? ` (exit code ${outcome.status})` : ""}`;
    case "idle": return `Already idle at the prompt${outcome.status !== undefined ? ` (last exit code ${outcome.status})` : ""}`;
    case "turn": return `The agent's turn ended (${outcome.state})`;
    case "exited": return `Exited${outcome.status !== undefined ? ` with code ${outcome.status}` : ""}`;
    case "finished": return "The worker returned its result";
    case "released": return outcome.reason === "user" ? "Released: the user stopped waiting" : "Released before the prompt cache expires";
    case "timeout": return "Timed out";
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

type Params = { panel?: string; file?: string; pid?: number; worker?: string; match?: string; timeout: number };

export default function waitTool(pi: ExtensionAPI, releases: Releases, background: BackgroundWorkers): void {
  pi.registerTool({
    name: "wait",
    label: "Wait",
    description: "Wait until a panel, log file, process or background worker is ready instead of sleeping. Returns at the first of: a line matching `match` (JavaScript regex) in new output; a panel's shell or gdb returning to its prompt; an agent in a panel (one hc reports status for, such as Pi) ending the turn panel_send started; the panel's or pid's process exiting; the worker's result; the user stopping the wait (`released`: nothing was stopped); 45 min after your last response, to keep the prompt cache (`released`: wait again); or `timeout` seconds. "
      + "Returns the new output and the outcome; a timeout is a result, not an error. A panel already idle at its prompt answers at once. "
      + "For a panel, new output is what no earlier panel_send or wait result returned. "
      + "A shell or gdb in a panel is seen back at its prompt only through OSC 133 marks (see panel_start). "
      + "For a file (on this machine), `match` is required and only text appended after the call counts, except that a file truncated or replaced at the path (as atomic writers rename a new file over it) is read from its start.",
    promptSnippet: "Wait for panel output, shell prompts, process exit, or log lines, instead of sleep",
    promptGuidelines: ["Never run sleep to wait for builds, servers, or panels; use wait so you continue as soon as the result is ready."],
    parameters: Type.Object({
      panel: Type.Optional(Type.String({ description: "Panel name." })),
      file: Type.Optional(Type.String({ description: "Log file on this machine to follow." })),
      pid: Type.Optional(Type.Integer({ minimum: 1, description: "Process on this machine to wait for." })),
      worker: Type.Optional(Type.String({ minLength: 1, description: "Worker the user moved to the background (do-...): returns do's result, again on later calls." })),
      match: Type.Optional(Type.String({ minLength: 1, description: "JavaScript regular expression tested against each new output line." })),
      timeout: Type.Integer({ minimum: 1, maximum: MAX_TIMEOUT_SECONDS, description: "Seconds; an upper bound, not an expected duration." }),
    }),
    outputSchema: Type.Object({
      output: Type.String({ description: "Output no earlier result returned." }),
      truncated: Type.Boolean(),
      state: Type.Union([Type.Literal("matched"), Type.Literal("prompt"), Type.Literal("idle"), Type.Literal("exited"), Type.Literal("finished"), Type.Literal("released"), Type.Literal("timeout")], {
        description: "idle: already at the prompt when the wait started. finished: the worker returned; output is its result. released: the user or the prompt cache limit stopped the wait; what it followed goes on.",
      }),
      exit_code: Type.Optional(Type.Integer()),
      matched_line: Type.Optional(Type.String()),
      wall_time_seconds: Type.Number(),
      warning: Type.Optional(Type.String()),
      name: Type.Optional(Type.String()),
    }),
    renderCall: (args) => renderCall("wait", args as Record<string, unknown>),
    async execute(id, params, signal, onUpdate, ctx) {
      const sources = [params.panel, params.file, params.pid, params.worker].filter((value) => value !== undefined);
      if (sources.length !== 1) throw new Error("Supply exactly one of panel, file, pid, or worker.");
      const release = releases.offer(id, "wait", ctx);
      try {
        return await follow(params, release, signal, onUpdate, ctx);
      } finally {
        release.end();
      }
    },
  });

  async function follow(params: Params, release: Release, signal: AbortSignal | undefined, onUpdate: AgentToolUpdateCallback<unknown> | undefined, ctx: ExtensionContext) {
    let regex: RegExp | undefined;
    try { regex = params.match === undefined ? undefined : new RegExp(params.match); }
    catch (error) { throw new Error(`Invalid match regex: ${error instanceof Error ? error.message : String(error)}`); }
    const startedAt = Date.now();
    const deadline = startedAt + params.timeout * 1000;
    let source: string;
    let panel: Panel | undefined;
    let hc: ReturnType<typeof requireHc>["hc"] | undefined;
    let log: Log | undefined;
    let offset = 0;
    let promptAfter: number | undefined;
    let outcome: Outcome | undefined;
    let end: number | undefined;
    let input: number | undefined;
    let lastLine: string | undefined;
    let agentPanel = false;
    let followed: fs.Stats | undefined;
    let result: Awaited<ReturnType<BackgroundWorkers["get"]>> | undefined;
    const released = release.signal;
    const releasedOutcome = (): Outcome | undefined => {
      const reason = release.reason();
      return reason && { kind: "released", reason };
    };
    const scan = async (after: number | undefined) => {
      const result = await scanOutput(log!, offset, regex, after, signal);
      offset = result.next;
      lastLine = result.lines.at(-1) ?? lastLine;
      if (result.found) end = result.found.end;
      return result;
    };

    if (params.worker !== undefined) {
      if (regex) throw new Error("match is not supported with worker.");
      const name = params.worker;
      const outcomeOf = background.get(name);
      if (!outcomeOf) throw new Error(`No background worker ${name}: it was never moved to the background, or it ended when Pi reloaded or left the session. Continue a stopped worker with do({resume: "${name}", task}).`);
      source = `worker ${name}`;
      const stop = signal ? AbortSignal.any([signal, released]) : released;
      result = await Promise.race([outcomeOf, delay(deadline - Date.now(), undefined, { signal: stop }).then(() => undefined, () => undefined)]);
      signal?.throwIfAborted();
      outcome = result ? { kind: "finished" } : releasedOutcome() ?? { kind: "timeout" };
    } else if (params.pid !== undefined) {
      if (regex) throw new Error("match is not supported with pid; wait for a panel or file instead.");
      source = `pid ${params.pid}`;
      while (processExists(params.pid) && !released.aborted && Date.now() < deadline) await delay(POLL_MS, undefined, { signal });
      outcome = processExists(params.pid) ? releasedOutcome() ?? { kind: "timeout" } : { kind: "exited" };
    } else if (params.file !== undefined) {
      if (!regex) throw new Error("A file wait needs match: a file has no prompt or exit to wait for.");
      const file = path.resolve(ctx.cwd, params.file.replace(/^~(?=\/|$)/, os.homedir()));
      if (!fs.existsSync(file)) throw new Error(`File does not exist: ${file}. If a panel or process creates it, wait on that panel or pid instead.`);
      log = { machine: localMachine, file };
      source = file;
      followed = await fs.promises.stat(file);
      offset = followed.size;
    } else {
      hc = requireHc().hc;
      panel = await requirePanel(hc, validateName(params.panel!), signal);
      log = panel.log;
      source = `panel ${panel.name}`;
      const state = await panelState(hc, panel, signal);
      agentPanel = state.agent !== undefined;
      const size = await logSize(log, signal);
      offset = panel.cursor <= size ? panel.cursor : 0;
      if (panel.input === offset) input = offset;
      const last = await lastPromptMark(log, size, signal);
      const idle = last && last.kind !== "C" && (panel.input === undefined || last.end > panel.input) ? last : undefined;
      // An idle or exited panel answers at once, after the output still pending since the cursor.
      const now: Outcome | undefined = !state.live ? { kind: "exited", status: state.exitCode }
        : state.agent && agentTurnEnded(state.agent, panel.turn) ? { kind: "turn", state: state.agent.state }
        : idle ? { kind: "idle", ...idle.status !== undefined && { status: idle.status } } : undefined;
      if (now) {
        const found = (await scan(now.kind === "idle" || now.kind === "turn" ? offset : undefined)).found?.outcome;
        outcome = found?.kind === "matched" ? found : now;
      } else promptAfter = size;
    }
    let start = offset;

    let lastState = Date.now();
    let lastProgress = Date.now();
    while (!outcome) {
      if (followed) {
        const now = await fs.promises.stat(log!.file).catch(() => undefined);
        // A file renamed over the path is new text from its start. Birth time tells a new file that reuses the old inode.
        if (now && (now.ino !== followed.ino || now.birthtimeMs !== followed.birthtimeMs)) {
          followed = now;
          offset = start = 0;
        }
      }
      const result = await scan(promptAfter);
      if (result.found) { outcome = result.found.outcome; break; }
      if (result.exitStatus !== undefined) { outcome = { kind: "exited", status: result.exitStatus }; break; }
      if (result.more) continue;
      if (panel && hc && Date.now() - lastState >= STATE_POLL_MS) {
        lastState = Date.now();
        const state = await panelState(hc, panel, signal);
        if (!state.live) {
          const final = await scan(promptAfter);
          outcome = final.found?.outcome ?? { kind: "exited", status: final.exitStatus ?? state.exitCode };
          break;
        }
        if (state.agent && agentTurnEnded(state.agent, panel.turn)) {
          const final = await scan(promptAfter);
          outcome = final.found?.outcome ?? { kind: "turn", state: state.agent.state };
          break;
        }
      }
      outcome = releasedOutcome();
      if (outcome) break;
      if (Date.now() >= deadline) { outcome = { kind: "timeout" }; break; }
      if (Date.now() - lastProgress >= PROGRESS_MS) {
        lastProgress = Date.now();
        onUpdate?.({
          content: [{ type: "text", text: `Waiting ${duration(Date.now() - startedAt)} for ${source}${lastLine !== undefined ? `; last line: ${lastLine}` : ""}` }],
          details: { source, elapsedMs: Date.now() - startedAt },
        });
      }
      await delay(POLL_MS, undefined, { signal });
    }

    const stop = end ?? offset;
    // Lines scanned past a match stay pending for the next wait.
    if (panel && hc) await saveCursor(hc, panel, stop);
    const elapsedMs = Date.now() - startedAt;
    // Right after panel_send, drop the echoed line as panel_send does.
    const text = result ? result.content.map((block) => block.type === "text" ? block.text : "").join("\n") : !log ? "" : input !== undefined ? await commandOutput(log, input, stop, signal) : await outputSince(log, start <= stop ? start : 0, stop, signal);
    const { content: output, truncated } = truncateTail(text);
    // Such a match can never come: the output went to an earlier result.
    if (outcome.kind === "idle" && regex && !output.trim()) throw new Error(`${source} is idle at its prompt with no new output; an earlier panel_send or wait result returned it.`);
    const reporting = outcome.kind === "timeout" && panel && !regex && !agentPanel
      ? await promptReporting(log!, await logSize(log!, signal), panel.input, signal) : undefined;
    const warning = reporting && reporting.kind !== "prompt"
      ? "No OSC 133 prompt marks were seen, so wait without match ends only at an exit or the timeout (see panel_start)." : undefined;
    const status = "status" in outcome ? outcome.status : undefined;
    const note = params.worker !== undefined && !result ? "The worker still runs in the background."
      : outcome.kind === "released" ? `Nothing was stopped or cancelled.${outcome.reason === "cache" ? " Wait again to keep waiting." : ""}` : undefined;
    return {
      ...result?.isError && { isError: true },
      content: [{ type: "text" as const, text: [output, truncated ? "Output truncated to its last lines." : undefined, `${describe(outcome)} after ${duration(elapsedMs)}.`, warning, note].filter(Boolean).join("\n\n") }],
      details: { source, elapsedMs },
      structuredContent: {
        output, truncated, state: outcome.kind,
        ...status !== undefined && { exit_code: status },
        ...outcome.kind === "matched" && { matched_line: outcome.line },
        wall_time_seconds: Math.round(elapsedMs / 100) / 10,
        ...warning && { warning },
        ...panel && { name: panel.name },
        ...params.worker !== undefined && { name: params.worker },
      },
    };
  }
}
