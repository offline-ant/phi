// panel_start/read/send/close: named shell terminals in hc, here or on an added machine. hc keeps the
// record: labels hold the name, the capture log and the shared wait cursor. A panel ends with the Pi that
// started it (hc does it here; this Pi does it on other machines when it quits).
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_MAX_LINES, truncateTail, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { hcKill, hcRemove, hcTerminal, hcTerminals, isHcError, type Hc, type HcTerminal } from "../../lib/hc.ts";
import { commandSummary, HEAVY_LABEL, heavyRunFunction, hostOf } from "../../lib/heavy-status.ts";
import { localMachine, machineFor, remoteMachine, type Machine } from "./machine.ts";
import { capturedArgv, commandOutput, logSize, outputSince, PROMPT_INTEGRATION, PROMPT_INTEGRATION_HINT, promptReporting, promptWarning, scanOutput, type Log } from "./panel-output.ts";
import { requireHc } from "./place.ts";
import { childRemoteLocation, formatRemoteLocation } from "./remote-session.ts";
import { remoteTerminalArgv, shellQuote } from "./ssh.ts";
import { renderCall } from "./render.ts";
import { ownTerminal, releaseTerminal, startTerminal } from "./runner.ts";

const DEFAULT_LINES = 500;
/** Terminals answer input asynchronously; settle briefly so the returned output shows the effect. */
const SETTLE_MS = 250;
const COMMAND_GRACE_MS = 5000;
const POLL_MS = 150;
/** Typing waits out a person's draft (hc's draft_wait, 60 s by default) before it answers. */
const TYPE_TIMEOUT_MS = 90_000;
const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
/** Printed once a heavy panel's command holds the lock; the panel's Pi watches its log for it. */
const HEAVY_RUNNING = "phi-heavy: running";
const HEAVY_POLL_MS = 1000;

/**
 * The command in one of the execution host's heavy slots. The slot lives exactly as long as the panel's
 * shell (its command's exit, panel_close, or Pi quitting end it), so no prompt detection is involved.
 */
export function heavyCommand(command: string): string {
  return `${heavyRunFunction()}\nprintf '%s\\n' 'phi-heavy: waiting for a heavy slot'\n`
    + `heavy_run bash -c 'printf "%s\\n" "${HEAVY_RUNNING}"; eval "$1"' bash ${shellQuote(command)}`;
}

/** Mark the panel running once its log shows the lock taken; stop when the panel ends. Display only. */
async function followHeavyPanel(hc: Hc, address: string, log: Log, label: { host: string; jobs: Array<{ command: string; running: boolean; since: number }> }): Promise<void> {
  try {
    for (let offset = 0; ; await delay(HEAVY_POLL_MS, undefined, { ref: false })) {
      const size = await logSize(log);
      const text = (await log.machine.readRange(log.file, offset, size)).toString("latin1");
      if (text.includes(HEAVY_RUNNING)) {
        const jobs = label.jobs.map((job) => ({ ...job, running: true, since: Date.now() }));
        await hc.call("terminal.label", { terminal: address, labels: { [HEAVY_LABEL]: JSON.stringify({ ...label, jobs }) } });
        return;
      }
      offset = Math.max(offset, size - HEAVY_RUNNING.length);
      // A finished panel's label is ignored by viewers; nothing to clear.
      if ((await hcTerminal(hc, address))?.state !== "live") return;
    }
  } catch { /* hc or the log went away: the panel ended with it. */ }
}

export interface Panel {
  name: string;
  address: string;
  machine: Machine;
  log: Log;
  terminal: HcTerminal;
  /** Output before this offset was already returned. */
  cursor: number;
  /** Log size when text was last typed with panel_send. */
  input?: number;
  /** For a panel running an agent hc reports status for: its finished turns when text was last typed. */
  turn?: number;
}

/** An agent's status as hc reports it: whether it works, and how many turns it finished. */
export interface AgentState {
  state: string;
  turn: number;
}

/**
 * Whether an agent's turn ended since `sentTurn` (its turn count when text was typed), or, without
 * one, whether it is not working. A blocked or failed agent waits for input, so that ends it too.
 */
export function agentTurnEnded(agent: AgentState, sentTurn: number | undefined): boolean {
  if (agent.state === "blocked" || agent.state === "error") return true;
  return agent.state !== "working" && (sentTurn === undefined || agent.turn > sentTurn);
}

export function validateName(name: string): string {
  if (!NAME_RE.test(name)) throw new Error("Panel names start with a lowercase letter and contain at most 32 lowercase letters, digits, '_' or '-'.");
  return name;
}

/** Start and close of one name wait for each other; lookups wait for both, so a tool batch acts in call order. */
const operations = new Map<string, Promise<unknown>>();
export async function withNameOperation<T>(name: string, action: () => Promise<T>): Promise<T> {
  const previous = operations.get(name) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(action);
  operations.set(name, next);
  try { return await next; }
  finally { if (operations.get(name) === next) operations.delete(name); }
}
const settled = async (name: string): Promise<void> => { await operations.get(name)?.catch(() => undefined); };

const machineOf = (hc: Hc, address: string): Machine => {
  const slash = address.indexOf("/");
  return slash < 0 ? localMachine : remoteMachine(hc, address.slice(0, slash));
};

function toPanel(hc: Hc, terminal: HcTerminal): Panel {
  const machine = machineOf(hc, terminal.address);
  const input = terminal.labels["phi.input"];
  const turn = terminal.labels["phi.turn"];
  return {
    name: terminal.labels["phi.name"], address: terminal.address, machine, terminal,
    log: { machine, file: terminal.labels["phi.log"] },
    cursor: Number(terminal.labels["phi.cursor"] ?? 0) || 0,
    ...input ? { input: Number(input) } : {},
    ...turn ? { turn: Number(turn) } : {},
  };
}

export async function findPanel(hc: Hc, name: string, signal?: AbortSignal): Promise<Panel | undefined> {
  const found = (await hcTerminals(hc, { phi: "panel", "phi.name": validateName(name) }, signal)).sort((a, b) => b.created_ms - a.created_ms)[0];
  return found && toPanel(hc, found);
}

export async function requirePanel(hc: Hc, name: string, signal?: AbortSignal): Promise<Panel> {
  await settled(name);
  const panel = await findPanel(hc, name, signal);
  if (!panel) throw new Error(`No panel named '${name}'. /orchestration lists panels.`);
  return panel;
}

/** Remember how far output was returned (and where typed input began), for every session using the panel. */
export async function saveCursor(hc: Hc, panel: Panel, cursor: number, input?: number | null, turn?: number | null): Promise<void> {
  const labels: Record<string, string> = { "phi.cursor": String(cursor) };
  if (input !== undefined) labels["phi.input"] = input === null ? "" : String(input);
  if (turn !== undefined) labels["phi.turn"] = turn === null ? "" : String(turn);
  await hc.call("terminal.label", { terminal: panel.address, labels });
}

/** The panel's live state: finished terminals report their exit code. */
export async function panelState(hc: Hc, panel: Panel, signal?: AbortSignal): Promise<{ live: boolean; exitCode?: number; agent?: AgentState }> {
  const terminal = await hcTerminal(hc, panel.address, signal);
  if (!terminal) throw new Error(`Panel '${panel.name}' (${panel.address}) is gone from hc. Close it and start a new one.`);
  if (terminal.state !== "live") return { live: false, ...terminal.exit_code != null && { exitCode: terminal.exit_code } };
  return { live: true, ...terminal.status && { agent: { state: terminal.status.state, turn: terminal.turn ?? 0 } } };
}

/** Type into a terminal; hc refuses while a new terminal's screen settles, so retry that for a while. */
async function type(hc: Hc, method: "terminal.send" | "terminal.keys", params: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
  for (const deadline = Date.now() + 15_000; ; await delay(250, undefined, { signal })) {
    try {
      await hc.call(method, params, { signal, timeoutMs: TYPE_TIMEOUT_MS });
      return;
    } catch (error) {
      if (!isHcError(error, "unavailable") || !/still starting/.test(error.message) || Date.now() >= deadline) throw error;
    }
  }
}

const seconds = (ms: number): number => Math.round(ms / 100) / 10;
const notes = (text: string, more: Array<string | undefined>): string => [text, ...more].filter(Boolean).join("\n\n") || "(no output)";
const bounded = (text: string, lines?: number): { output: string; truncated: boolean } => {
  const result = truncateTail(text, { maxLines: lines });
  return { output: result.content, truncated: result.truncated };
};

const nameSchema = Type.String({ description: "Panel name." });
const panelFields = { name: Type.String(), terminal: Type.String() };

export default function panelTools(pi: ExtensionAPI, commandGraceMs = COMMAND_GRACE_MS): void {
  /** Prompt-mark warnings already given, to the model and the user: once per panel and program. */
  const notified = new Set<string>();

  pi.registerTool({
    name: "panel_start",
    label: "Start Panel",
    description: "Start a long-running command in a named hc terminal panel: a server, watcher, or interactive program. The command runs in a bash login shell (sh without bash). "
      + "The panel ends when this Pi quits. After its command exits, its output stays readable and its name reserved until panel_close, but it accepts no more input. "
      + `To run several commands in sequence, start an interactive shell or gdb that reports its prompt with OSC 133 marks (\`fish\` 4+, or \`bash --rcfile ${PROMPT_INTEGRATION.bash} -i\`); panel_send then returns each command's output and exit status, and wait sees it finish. ${PROMPT_INTEGRATION_HINT} `
      + "With heavy, the command waits for one of the execution host's heavy slots and holds it until it exits (see bash's heavy): use it for long builds and test batches you follow with wait, never for servers, watchers or interactive programs. "
      + "Use built-in bash for ordinary foreground commands. Use wait, never sleep, to react when its output, shell prompt, or exit is ready. With `on`, it runs on that hc machine and `folder` is a path there. Without `on`, when this session's tools run on an SSH host, the command runs there through `ssh -t` and `folder` is a path there. Returns the panel name.",
    parameters: Type.Object({
      name: nameSchema,
      command: Type.String({ minLength: 1 }),
      folder: Type.Optional(Type.String({ description: "Working directory (default: the current one; with on, that path there if it exists, else home)." })),
      on: Type.Optional(Type.String({ minLength: 1, description: "hc machine to run it on (hc machine ls). Default: this machine." })),
      heavy: Type.Optional(Type.Boolean({ description: "Hold one of the execution host's heavy slots from start to exit; queued until one is free." })),
    }),
    outputSchema: Type.Object({ ...panelFields, cwd: Type.String(), on: Type.Optional(Type.String()), remote: Type.Optional(Type.String({ description: "SSH target the command runs on." })) }),
    renderCall: (args) => renderCall("panel_start", args as Record<string, unknown>),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { hc, terminal } = requireHc();
      const name = validateName(params.name);
      return withNameOperation(name, async () => {
        if (await findPanel(hc, name, signal)) throw new Error(`Panel '${name}' already exists. Close it before reusing its name.`);
        const machine = await machineFor(hc, params.on, signal);
        // A panel here follows this session's SSH target: the capture stays local, the command runs there.
        const remote = machine.on === undefined ? await childRemoteLocation(params.folder, signal) : undefined;
        const localCwd = remote ? ctx.cwd : await machine.directory(params.folder, ctx.cwd, signal);
        // Locked inside the remote script, so the lock is the execution host's.
        const shown = params.heavy ? heavyCommand(params.command) : params.command;
        const command = remote ? `exec ${remoteTerminalArgv(remote.destination, remote.cwd, shown).map(shellQuote).join(" ")}` : shown;
        const cwd = remote?.cwd ?? localCwd;
        const dir = await machine.tempDir("phi-panel-", signal);
        const log = `${dir}/output.log`;
        const heavy = params.heavy ? { host: hostOf(remote?.destination ?? machine.on), jobs: [{ command: commandSummary(params.command), running: false, since: Date.now() }] } : undefined;
        let address: string;
        try {
          address = await startTerminal({
            hc, parent: terminal, machine, kind: "panel", name, cwd: localCwd, outlive: false, rm: false,
            argv: capturedArgv(log, command), extraLabels: { "phi.log": log, "phi.cursor": "0", "phi.input": "", ...heavy && { [HEAVY_LABEL]: JSON.stringify(heavy) } },
          });
        } catch (error) {
          await machine.remove(dir).catch(() => undefined);
          throw error;
        }
        ownTerminal(hc, address);
        if (heavy) void followHeavyPanel(hc, address, { machine, file: log }, heavy);
        return {
          content: [{ type: "text", text: name }],
          details: { name, terminal: address, cwd, on: machine.on, remote: remote && formatRemoteLocation(remote), command: params.command },
          structuredContent: { name, terminal: address, cwd, ...machine.on && { on: machine.on }, ...remote && { remote: formatRemoteLocation(remote) } },
        };
      });
    },
  });

  pi.registerTool({
    name: "panel_read",
    label: "Read Panel",
    description: `Read the screen and history of a panel, including one whose process has exited. Defaults to ${DEFAULT_LINES} lines, bounded to ${DEFAULT_MAX_LINES} lines or 50KB. Reads are repeatable snapshots, not an incremental log.`,
    parameters: Type.Object({ name: nameSchema, lines: Type.Optional(Type.Integer({ minimum: 1, maximum: DEFAULT_MAX_LINES })) }),
    outputSchema: Type.Object({
      output: Type.String(), truncated: Type.Boolean(),
      state: Type.Union([Type.Literal("running"), Type.Literal("idle"), Type.Literal("exited")]), ...panelFields,
    }),
    renderCall: (args) => renderCall("panel_read", args as Record<string, unknown>),
    async execute(_id, params, signal) {
      const { hc } = requireHc();
      const panel = await requirePanel(hc, params.name, signal);
      const lines = params.lines ?? DEFAULT_LINES;
      const text = (await hc.call<{ text: string }>("terminal.read", { terminal: panel.address, lines }, { signal })).text;
      const output = bounded(text.trimEnd(), lines);
      const state = !(await panelState(hc, panel, signal)).live ? "exited"
        : (await promptReporting(panel.log, await logSize(panel.log, signal), undefined, signal)).kind === "prompt" ? "idle" : "running";
      return {
        content: [{ type: "text", text: notes(output.output, [output.truncated ? "Output truncated to its last lines." : undefined,
          state === "running" ? "Still running; use wait instead of reading again." : undefined]) }],
        details: { name: panel.name, terminal: panel.address },
        structuredContent: { ...output, state, name: panel.name, terminal: panel.address },
      };
    },
  });

  pi.registerTool({
    name: "panel_send",
    label: "Send to Panel",
    description: "Type a line of text (pasted, then Enter) or press keys (hc names: enter, esc, tab, up, ctrl+c, …) in a panel, then return the output since that input. Supply exactly one of text or keys. A panel whose command has exited accepts no input. "
      + `Text typed at a shell or gdb prompt with OSC 133 marks (see panel_start; also over ssh) returns that command's whole output (and a shell's exit status) when it finishes within ${commandGraceMs / 1000} seconds; a longer command returns its output so far and is still running, so follow it with wait. `
      + "Keys and input to a running program return the output after a short settle; use panel_read for the screen of a full-screen program. Text sent to an agent hc reports status for (such as Pi) needs no prompt marks: wait follows its turn. Text sent anywhere else returns a warning, once per panel and program: wait without match cannot see it finish.",
    parameters: Type.Object({
      name: nameSchema,
      text: Type.Optional(Type.String()),
      keys: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    }),
    outputSchema: Type.Object({
      output: Type.String({ description: "Output since the input." }), truncated: Type.Boolean(),
      state: Type.Union([Type.Literal("finished"), Type.Literal("running"), Type.Literal("exited"), Type.Literal("sent")], {
        description: "sent: not followed (keys, or input to a running program or unmarked shell).",
      }),
      exit_code: Type.Optional(Type.Integer()), wall_time_seconds: Type.Number(), warning: Type.Optional(Type.String()), ...panelFields,
    }),
    renderCall: (args) => renderCall("panel_send", args as Record<string, unknown>),
    async execute(_id, params, signal, _onUpdate, ctx) {
      if ((params.text === undefined) === (params.keys === undefined)) throw new Error("Supply exactly one of text or keys.");
      const { hc } = requireHc();
      const panel = await requirePanel(hc, params.name, signal);
      const state = await panelState(hc, panel, signal);
      if (!state.live) {
        throw new Error(`The command of panel '${panel.name}' exited${state.exitCode !== undefined ? ` with status ${state.exitCode}` : ""}; input would reach nothing. `
          + "Read its final output with panel_read, then close it and start a new panel. To run several commands in sequence, start a panel whose command is an interactive shell.");
      }
      const log = panel.log;
      const before = await logSize(log, signal);
      // Only a shell idle at its prompt reports when a typed line is done.
      const atPrompt = params.text !== undefined && (await promptReporting(log, before, undefined, signal)).kind === "prompt";
      const input = before;
      // An agent (hc reports its status) ends its turn instead of reporting a prompt; wait follows its turns.
      const agent = params.text !== undefined ? (await panelState(hc, panel, signal)).agent : undefined;
      await saveCursor(hc, panel, input, params.text !== undefined ? input : undefined, params.text !== undefined ? agent?.turn ?? null : undefined);
      const sentAt = Date.now();
      if (params.text !== undefined) await type(hc, "terminal.send", { terminal: panel.address, text: params.text, force: true }, signal);
      else await type(hc, "terminal.keys", { terminal: panel.address, keys: params.keys }, signal);

      const respond = async (kind: "finished" | "running" | "exited" | "sent", text: string, shownTo: number, status?: number, warning?: string) => {
        await saveCursor(hc, panel, shownTo);
        const output = bounded(text);
        const elapsed = seconds(Date.now() - sentAt);
        const statusNote = kind === "running" ? `Still running after ${elapsed}s; use wait to follow it.`
          : kind === "exited" ? `The panel's command exited${status !== undefined ? ` with code ${status}` : ""}.`
          : status ? `Exit code ${status}.` : undefined;
        return {
          content: [{ type: "text" as const, text: notes(output.output, [output.truncated ? "Output truncated to its last lines." : undefined, statusNote, warning]) }],
          details: { name: panel.name, terminal: panel.address },
          structuredContent: { ...output, state: kind, ...status !== undefined && { exit_code: status }, wall_time_seconds: elapsed, ...warning && { warning }, name: panel.name, terminal: panel.address },
        };
      };

      if (atPrompt) {
        const deadline = Date.now() + commandGraceMs;
        let offset = input;
        for (;;) {
          const scan = await scanOutput(log, offset, undefined, input, signal);
          offset = scan.next;
          if (scan.found?.outcome.kind === "prompt") {
            // A nested shell's first prompt (ssh) also ends the line that started it.
            return respond("finished", await commandOutput(log, input, scan.found.end, signal), scan.found.end, scan.found.outcome.status);
          }
          if (scan.more) continue;
          const live = scan.exitStatus === undefined && Date.now() < deadline ? await panelState(hc, panel, signal) : undefined;
          if (scan.exitStatus !== undefined || (live && !live.live)) {
            const size = await logSize(log, signal);
            return respond("exited", await commandOutput(log, input, size, signal), size, scan.exitStatus ?? live?.exitCode);
          }
          if (Date.now() >= deadline) {
            const size = await logSize(log, signal);
            return respond("running", await commandOutput(log, input, size, signal), size);
          }
          await delay(POLL_MS, undefined, { signal });
        }
      }
      await delay(SETTLE_MS, undefined, { signal });
      const size = await logSize(log, signal);
      // Keys usually interrupt or answer a program; only typed lines are commands to wait for.
      if (params.keys !== undefined) return respond("sent", await outputSince(log, input, size, signal), size);
      if (agent) return respond("sent", await commandOutput(log, input, size, signal), size);
      const reporting = await promptReporting(log, size, input, signal);
      const key = `${panel.address}:${reporting.kind}:${reporting.kind === "program" ? reporting.mark : ""}`;
      const warning = notified.has(key) ? undefined : promptWarning(reporting);
      if (warning) {
        notified.add(key);
        if (ctx.hasUI) ctx.ui.notify(`Panel ${panel.name}: ${warning}`, "warning");
      }
      return respond("sent", await commandOutput(log, input, size, signal), size, undefined, warning);
    },
  });

  pi.registerTool({
    name: "panel_close",
    label: "Close Panel",
    description: "End a panel's program, forget its terminal and capture log, and release its name.",
    parameters: Type.Object({ name: nameSchema }),
    renderCall: (args) => renderCall("panel_close", args as Record<string, unknown>),
    async execute(_id, params, signal) {
      const { hc } = requireHc();
      const name = validateName(params.name);
      return withNameOperation(name, async () => {
        const panel = await findPanel(hc, name, signal);
        if (!panel) throw new Error(`No panel named '${name}'. /orchestration lists panels.`);
        await closePanel(hc, panel);
        return { content: [{ type: "text", text: name }], details: { name, terminal: panel.address } };
      });
    },
  });
}

/** End the program, wait for hc to see it end, then remove the record and the log. Runs to its end once started. */
export async function closePanel(hc: Hc, panel: Panel): Promise<void> {
  await hcKill(hc, panel.address);
  for (let attempt = 0; attempt < 50; attempt++) {
    const terminal = await hcTerminal(hc, panel.address);
    if (!terminal || terminal.state === "finished") break;
    await delay(100);
  }
  await hcRemove(hc, panel.address);
  releaseTerminal(panel.address);
  if (panel.log.file) await panel.machine.remove(panel.log.file.replace(/\/output\.log$/, "")).catch(() => undefined);
}
