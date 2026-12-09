// The parent side of a worker: start its Pi in an hc terminal, follow status.json, result.json and
// the terminal until the result arrives, and end the terminal on cancellation.
import { setTimeout as delay } from "node:timers/promises";
import { truncateTail, type AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import { hcKill, hcTerminal, type Hc, type HcTerminal } from "../../lib/hc.ts";
import { REMOTE_ENV } from "../../lib/remote.ts";
import type { Machine } from "./machine.ts";
import { artifact, formatResult, formatRetryTime, parseResult, parseStatus, WORKER_ENV, type WorkerResult } from "./protocol.ts";
import { lastAssistantText } from "./session.ts";

const RESULT_POLL_MS = 1000;
const STATE_POLL_MS = 2000;
const PROGRESS_MS = 5000;
const RUN_TIMEOUT_MS = 30_000;
/** How long the terminal's state may stay unreadable before the worker counts as lost. */
const HC_OUTAGE_MS = 120_000;
const PREVIEW_LINES = 12;
const PREVIEW_BYTES = 8192;
const TAIL_BYTES = 256 * 1024;

/**
 * Terminals on other machines this process started that must end with it: hc ends a child with its
 * parent's program only on the parent's own core. Kept across extension reloads.
 */
const owned: Map<string, Hc> = ((globalThis as Record<symbol, unknown>)[Symbol.for("phi:owned-terminals")] ??= new Map()) as Map<string, Hc>;

export function ownTerminal(hc: Hc, address: string): void {
  if (address.includes("/")) owned.set(address, hc);
}

export function releaseTerminal(address: string): void {
  owned.delete(address);
}

/** End every owned terminal: called when this Pi quits. */
export async function endOwnedTerminals(): Promise<void> {
  await Promise.allSettled([...owned].map(([address, hc]) => hcKill(hc, address)));
  owned.clear();
}

/** The Pi a child runs: PHI_PI (an absolute cli.js or a command), else this Pi here and `pi` there. */
export function piCommand(machine: Machine, env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env.PHI_PI;
  if (configured) return configured.endsWith(".js") ? [process.execPath, configured] : [configured];
  const script = process.argv[1];
  return machine.on === undefined && script?.endsWith("cli.js") ? [process.execPath, script] : ["pi"];
}

/** Labels phi gives its terminals: what it is, its name, and the terminal that started it. */
export type PhiKind = "worker" | "panel" | "fork";
export const phiLabels = (kind: PhiKind, name: string, parent: string): Record<string, string> =>
  ({ phi: kind, "phi.name": name, "phi.parent": parent });

export interface TerminalSpec {
  hc: Hc;
  /** The terminal that starts it (`phi.parent`), and its hc parent unless `hcParent` is given. */
  parent: string;
  /** hc parent when it is not `parent`: a fork is its starter's sibling (null: none). */
  hcParent?: string | null;
  machine: Machine;
  kind: PhiKind;
  name: string;
  argv: string[];
  cwd: string;
  env?: Record<string, string>;
  /** Forks outlive the parent's program; workers and panels end with it (hc does it here, this process there). */
  outlive: boolean;
  /** Remove the record once the program exits. */
  rm: boolean;
  extraLabels?: Record<string, string>;
}

/** Start a terminal on the spec's machine; returns its address (`t7`, or `pc/t7` there). */
export async function startTerminal(spec: TerminalSpec): Promise<string> {
  const remote = spec.machine.on !== undefined;
  // hc parents live on one core: a terminal there has none, so this process ends its workers itself.
  const result = await spec.hc.call<HcTerminal>("terminal.run", {
    argv: spec.argv, cwd: spec.cwd, env: spec.env ?? {},
    labels: { ...phiLabels(spec.kind, spec.name, spec.parent), ...spec.extraLabels },
    no_notify: true, rm: spec.rm, keep: false, outlive_parent: spec.outlive,
    ...remote ? { on: spec.machine.on, no_parent: true }
      : spec.hcParent === null ? { no_parent: true } : { parent: spec.hcParent ?? spec.parent },
  }, { timeoutMs: RUN_TIMEOUT_MS });
  if (typeof result.address !== "string") throw new Error("hc started a terminal without an address");
  return result.address;
}

export interface WorkerRun {
  hc: Hc;
  parent: string;
  machine: Machine;
  id: string;
  name: string;
  /** Display title, labelled `phi.title` for viewers such as the Herdr app. */
  title: string;
  cwd: string;
  sessionFile: string;
  /** Pi's arguments after the session: model, thinking and context options. */
  args: string[];
  env: Record<string, string>;
  artifactDir: string;
  prompt: string;
}

export interface WorkerProgress {
  name: string;
  terminal?: string;
  machine?: string;
  sessionFile: string;
  status: string;
  elapsedMs: number;
  retryAt?: number;
}

/** A worker that finished with an error result; the result's fields stay available. */
export class WorkerResultError extends Error {
  readonly result: WorkerResult;
  constructor(message: string, result: WorkerResult) {
    super(message);
    this.result = result;
  }
}

/** What the worker added to its session since the preview began: user and assistant text and tool calls. */
export function previewLines(text: string): string[] {
  const textOf = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap((block) => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n") : "";
  return text.split("\n").flatMap((line) => {
    let entry: { type?: string; message?: { role?: string; content?: unknown } };
    try { entry = JSON.parse(line); } catch { return []; } // a tail's first line can be a fragment
    if (entry?.type !== "message" || !entry.message) return [];
    const { role, content } = entry.message;
    if (role === "user") return textOf(content).trim().split("\n").filter(Boolean).map((part) => `> ${part}`);
    if (role !== "assistant") return [];
    const calls = (Array.isArray(content) ? content : []).flatMap((block) => block?.type === "toolCall"
      ? [`${String(block.name)} ${JSON.stringify(block.arguments ?? {}).slice(0, 120)}`] : []);
    return [...textOf(content).trim().split("\n").filter(Boolean), ...calls];
  });
}

async function sessionTail(machine: Machine, file: string, from: number, signal?: AbortSignal): Promise<string> {
  const size = await machine.size(file, signal) ?? 0;
  if (size <= from) return "";
  return (await machine.readRange(file, Math.max(from, size - TAIL_BYTES), size, signal)).toString("utf8");
}

/**
 * Start the worker and wait for its result. Throws on cancellation, on an exit without a result, and
 * when hc cannot report the terminal's state for `hcOutageMs`.
 */
export async function runWorker(run: WorkerRun, options: { signal?: AbortSignal; onUpdate?: AgentToolUpdateCallback<WorkerProgress>; hcOutageMs?: number }): Promise<WorkerResult> {
  const { hc, machine } = run;
  const { signal, hcOutageMs = HC_OUTAGE_MS } = options;
  const startedAt = Date.now();
  const sessionStart = await machine.size(run.sessionFile, signal) ?? 0;
  const progress = (status: string, text: string, terminal?: string, retryAt?: number): void => options.onUpdate?.({
    content: [{ type: "text", text }],
    details: { name: run.name, terminal, machine: machine.on, sessionFile: run.sessionFile, status, elapsedMs: Date.now() - startedAt, ...retryAt !== undefined && { retryAt } },
  });
  progress("starting", `Starting worker ${run.name}${machine.on ? ` on ${machine.on}` : ""}.`);
  const terminal = await startTerminal({
    hc, parent: run.parent, machine, kind: "worker", name: run.name, cwd: run.cwd, outlive: false, rm: true,
    argv: [...piCommand(machine), "--session", run.sessionFile, ...run.args, run.prompt],
    env: { ...run.env, [WORKER_ENV]: run.artifactDir },
    extraLabels: { "phi.title": run.title },
  });
  ownTerminal(hc, terminal);
  const files = [artifact(run.artifactDir, "result.json"), artifact(run.artifactDir, "status.json")];
  const readResult = async (): Promise<{ result?: WorkerResult; status?: string }> => {
    const [result, status] = await machine.readTexts(files, signal);
    return { result: result === undefined ? undefined : parseResult(result, run.id), status };
  };
  let ended = false;
  try {
    let lastState = 0;
    let lastProgress = Date.now();
    let failingSince: number | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const read = await readResult();
      if (read.result) return read.result;
      const now = Date.now();
      let hcState: HcTerminal | undefined;
      if (now - lastState >= STATE_POLL_MS) {
        lastState = now;
        const polled = await hcTerminal(hc, terminal, signal)
          .then((state) => ({ kind: "read", state }) as const, (error: unknown) => ({ kind: "failed", error }) as const);
        signal?.throwIfAborted();
        if (polled.kind === "failed") {
          // A busy core can fail a read (terminal.get waits for its registry write to reach the disk); the worker runs on.
          failingSince ??= now;
          if (now - failingSince >= hcOutageMs) {
            const reason = polled.error instanceof Error ? polled.error.message : String(polled.error);
            throw new Error(`hc could not report worker ${run.name}'s terminal ${terminal} for ${Math.round((now - failingSince) / 1000)} s: ${reason}`);
          }
        } else {
          failingSince = undefined;
          hcState = polled.state;
        }
        if (polled.kind === "read" && (!hcState || hcState.state === "finished")) {
          ended = true;
          // The worker writes its result before it exits.
          const final = await readResult();
          if (final.result) return final.result;
          const last = lastAssistantText(await sessionTail(machine, run.sessionFile, sessionStart, signal).catch(() => ""));
          throw new Error([`Worker ${run.name} (${terminal}) exited${hcState?.exit_code != null ? ` with code ${hcState.exit_code}` : ""} before writing a result.`,
            ...last ? [`Its last reply:\n${last}`] : []].join("\n"));
        }
      }
      if (options.onUpdate && now - lastProgress >= PROGRESS_MS) {
        lastProgress = now;
        const status = parseStatus(read.status, run.id);
        const hcStatus = hcState?.status;
        const retryAt = status?.state === "running" ? status.retryAt : undefined;
        const [state, headline] = retryAt !== undefined
          ? ["quota-wait", `Worker ${run.name} waits for provider quota; retry at ${formatRetryTime(retryAt)}. Cancelling stops the retry.`]
          : status?.state === "waiting"
            ? ["waiting", [`Worker ${run.name} is waiting for you.`, status.waitingReason, `Attach to ${terminal} and type a message, or use /worker-return [text] there.`].filter(Boolean).join("\n")]
            : hcStatus?.state === "blocked"
              ? ["waiting", `Worker ${run.name} is waiting for you in a dialog${hcStatus.msg ? `: ${hcStatus.msg}` : ""}. Attach to ${terminal} to answer.`]
              : [status?.state ?? "running", `Worker ${run.name} is running (${Math.floor((now - startedAt) / 1000)}s).`];
        const tail = await sessionTail(machine, run.sessionFile, sessionStart, signal).catch(() => "");
        const lines = previewLines(tail);
        const preview = lines.length ? truncateTail(lines.join("\n"), { maxLines: PREVIEW_LINES, maxBytes: PREVIEW_BYTES }).content : "(no output yet)";
        progress(state, `${headline}\nTerminal: ${terminal}${machine.on ? ` on ${machine.on}` : ""}\n\n${preview}`, terminal, retryAt);
      }
      await delay(RESULT_POLL_MS, undefined, { signal });
    }
  } finally {
    if (!ended) {
      // A finished worker shuts itself down; give it a moment, then end whatever is left.
      for (let attempt = 0; attempt < 10 && !signal?.aborted; attempt++) {
        const state = await hcTerminal(hc, terminal).catch(() => undefined);
        if (!state || state.state === "finished") { ended = true; break; }
        await delay(500);
      }
      if (!ended) await hcKill(hc, terminal).catch(() => undefined);
    }
    releaseTerminal(terminal);
  }
}

/** The worker's result, thrown as a WorkerResultError when it is an error result. */
export async function runWorkerResult(run: WorkerRun, options: Parameters<typeof runWorker>[1]): Promise<WorkerResult> {
  const result = await runWorker(run, options);
  if (result.isError) throw new WorkerResultError(formatResult(result), result);
  return result;
}

/** A human-readable way to reopen a stopped worker's conversation, with its SSH target if it had one. */
export function resumeCommand(sessionFile: string, on?: string, remote?: string): string {
  const quote = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;
  return `hc run --bg${on ? ` --on ${on}` : ""} -- ${remote ? `env ${quote(`${REMOTE_ENV}=${remote}`)} ` : ""}pi --session ${quote(sessionFile)}`;
}

