// do: each worker a Pi in an hc terminal, from this conversation or fresh.
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { SELF_COMPACT_HANDOFF_EVENT, type SelfCompactHandoff } from "../../lib/events.ts";
import { hcTerminals } from "../../lib/hc.ts";
import { sessionInterface } from "../../lib/interface.ts";
import { REMOTE_ENV } from "../../lib/remote.ts";
import { trackToolOrigins } from "../../lib/tool-origins.ts";
import { machineFor } from "./machine.ts";
import { createCodemodeToggle, createModelLadder, formatLadder, lastRank, modelCliArgs, modelLabel, type ModelLadder } from "./models.ts";
import { childEnvironment, requireHc } from "./place.ts";
import { artifact, formatResult, makeWorkerId, SCOPE_RULE, WORKER_TOOL, workerPrompt, type ThinkingLevel, type WorkerContext, type WorkerRequest, type WorkerResult } from "./protocol.ts";
import { childRemoteLocation, formatRemoteLocation } from "./remote-session.ts";
import { renderCall, renderWorkerResult } from "./render.ts";
import { resumeCommand, runWorkerResult, WorkerResultError, type WorkerRun } from "./runner.ts";
import { childSessionDir, prepareSession, preCallLeafId, workerEntries } from "./session.ts";
import { workerTitle } from "./title.ts";

/** Persisted on the parent's branch at each start: everything `do({resume})` needs. */
export const WORKER_ENTRY = "phi:worker";
export interface WorkerRecord {
  name: string;
  sessionFile: string;
  sessionId: string;
  cwd: string;
  /** Display title from the task (workerTitle): the session name and the `phi.title` label. */
  title: string;
  /** hc machine; absent: this one. */
  on?: string;
  /** PI_REMOTE of a worker on this machine: its tools run there over SSH. */
  remote?: string;
  args: string[];
  model: { provider: string; id: string };
  thinkingLevel: ThinkingLevel;
}

/** The message that delivers a background worker's result. */
export const BACKGROUND_RESULT_MESSAGE = "phi:worker-result";
/** This Pi's background workers whose results are not delivered yet, by name, with the control that ends each. */
export type BackgroundWorkers = Map<string, AbortController>;

const CONTEXT_WARNING_ENTRY = "phi:worker-context-warning";
const CONTEXT_WARNING_PERCENT = 90;

const onParam = Type.Optional(Type.String({ minLength: 1, description: "Run the worker on this hc machine (hc machine ls): its Pi, session and tools run there. Default: this machine." }));
const doParams = Type.Object({
  task: Type.String({ minLength: 1, description: "Goal, scope, and desired result. Do not repeat established context; with fresh, give a complete brief." }),
  fresh: Type.Optional(Type.Boolean({ description: "Start without this conversation, from the folder's project instructions: for large standalone tasks." })),
  folder: Type.Optional(Type.String({ description: "With fresh: working directory; defaults to the current one. A path on the worker's machine, or on this session's SSH host when its tools run there." })),
  resume: Type.Optional(Type.String({ minLength: 1, description: "Continue this stopped worker from this conversation, by name (for example do-abc123), instead of starting a new one. Cannot be combined with fresh, folder, on or rank." })),
  on: onParam,
  background: Type.Optional(Type.Boolean({ description: "Return at once; the result arrives later as a message. Continue other work meanwhile; if you need the result first, end your turn: its arrival starts your next one." })),
}, { additionalProperties: false });

const outputSchema = Type.Object({
  state: Type.Union([Type.Literal("finished"), Type.Literal("failed"), Type.Literal("not_started"), Type.Literal("started")], { description: "not_started: the one-time context warning; retry to proceed. started: a background worker; its result arrives as a message." }),
  result: Type.String(),
  worker: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  thinking: Type.Optional(Type.String()),
  on: Type.Optional(Type.String()),
  remote: Type.Optional(Type.String({ description: "SSH target its tools ran on." })),
  retrospective: Type.Optional(Type.String()),
  guidance: Type.Optional(Type.Array(Type.Object({ position: Type.Integer(), text: Type.String() }), { description: "What a human did in this worker." })),
});
type Output = Static<typeof outputSchema>;
type Params = { task: string; fresh?: boolean; resume?: string; folder?: string; on?: string; rank?: number; background?: boolean };

const DESCRIPTION = "Run part of the task in a worker. It starts from this conversation, so give a brief goal; with fresh, it starts from the folder's project instructions instead, so give a complete brief. Pass resume to continue a stopped worker. Messages sent to the caller reach it only after do returns, so workers return blockers and questions in their result.";
const GUIDELINE = "Prefer do for non-trivial investigation, verification, review, and implementation within the current task. Give a brief goal; use fresh only occasionally for large, fully specified standalone assignments. Handle trivial work directly.";
const CONCURRENCY = "Batch independent do calls; they run concurrently. Wait for results before dependent reads, edits, or checks. Workers share files, not each other's conversation.";

export function findWorkerRecord(branch: readonly SessionEntry[], name: string): WorkerRecord | undefined {
  const entry = branch.findLast((candidate) => candidate.type === "custom" && candidate.customType === WORKER_ENTRY && (candidate.data as WorkerRecord)?.name === name);
  return entry?.type === "custom" ? entry.data as WorkerRecord : undefined;
}

const stoppedNotice = (name: string): string => `Worker ${name} stopped. Its conversation is saved; continue it with do({resume: "${name}", task: "..."}).`;
const failureText = (name: string, sessionCommand: string, info: string, error: unknown): string =>
  `${stoppedNotice(name)}\nTo reopen it yourself after it stopped: ${sessionCommand}\n\n${info}\n${error instanceof Error ? error.message : String(error)}`;

function output(state: Output["state"], result: Pick<WorkerResult, "result" | "retrospective" | "guidance">, worker: WorkerRecord): Output {
  return {
    state, result: result.result, worker: worker.name, model: modelLabel(worker.model), thinking: worker.thinkingLevel,
    ...worker.on && { on: worker.on },
    ...worker.remote && { remote: worker.remote },
    ...result.retrospective !== undefined && { retrospective: result.retrospective },
    ...result.guidance?.length ? { guidance: result.guidance } : {},
  };
}

/** A finished or failed run as the tool result; a failure that has no worker result is thrown. */
async function settle(run: Promise<WorkerResult>, worker: WorkerRecord, info: string, sessionCommand: string, details: Record<string, unknown>) {
  try {
    const result = await run;
    return {
      content: [{ type: "text" as const, text: `${info}\n\n${formatResult(result)}` }],
      details: { ...details, sessionCommand, result },
      structuredContent: output("finished", result, worker),
    };
  } catch (error) {
    const text = failureText(worker.name, sessionCommand, info, error);
    if (error instanceof WorkerResultError) {
      return { content: [{ type: "text" as const, text }], details: { result: error.result, sessionCommand }, isError: true, structuredContent: output("failed", error.result, worker) };
    }
    // Pi discards an error's details: the recovery call goes in its message.
    throw new Error(text);
  }
}

export default function workerTools(pi: ExtensionAPI, background: BackgroundWorkers = new Map()): void {
  let warned = false;
  let ladder: ModelLadder | null = null;
  let codemodeEnabled = true;
  const origin = trackToolOrigins(pi);
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === WORKER_TOOL && !codemode.refresh(ctx) && event.parentToolCallId !== undefined) {
      return { block: true, reason: "Codemode delegation is disabled. Enable /codemode-delegate or call the worker tool directly." };
    }
    return undefined;
  });

  const restoreWarning = (ctx: ExtensionContext): void => {
    warned = ctx.sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === CONTEXT_WARNING_ENTRY);
  };
  pi.on("session_start", async (_event, ctx) => restoreWarning(ctx));
  pi.on("session_tree", async (_event, ctx) => restoreWarning(ctx));

  async function newWorker(toolCallId: string, params: Params, ctx: ExtensionContext, hc: ReturnType<typeof requireHc>["hc"], signal?: AbortSignal): Promise<WorkerRecord> {
    const context: WorkerContext = params.fresh ? "project" : "inherit";
    const model = models.resolve(ctx, params.rank);
    const thinkingLevel = clampThinkingLevel(model, pi.getThinkingLevel()) as ThinkingLevel;
    const machine = await machineFor(hc, params.on, signal);
    // A worker here inherits this session's SSH target; its folder is a path there.
    const remote = machine.on === undefined ? await childRemoteLocation(params.folder, signal) : undefined;
    const cwd = remote ? ctx.cwd : await machine.directory(params.folder, ctx.cwd, signal);
    const sessionDir = await childSessionDir(machine, cwd, ctx, signal);
    const title = workerTitle(params.task);
    const mode = sessionInterface(ctx.sessionManager.getBranch());
    let prepared;
    if (context === "inherit") {
      const issued = origin(toolCallId);
      if (!issued) throw new Error("Cannot identify the model-issued worker call.");
      const parentSession = ctx.sessionManager.getSessionFile();
      if (!parentSession) throw new Error(`This session is not persisted; cannot start a worker.`);
      prepared = prepareSession({
        cwd, sessionDir, parentSession, entries: ctx.sessionManager.getEntries(),
        leafId: preCallLeafId(ctx.sessionManager.getBranch(), issued.toolName, issued.toolCallId),
        extra: (session) => workerEntries(session, { context, parentSession, task: params.task }, title, mode),
      });
    } else {
      prepared = prepareSession({ cwd, sessionDir, extra: (session) => workerEntries(session, { context, task: params.task }, title, mode) });
    }
    await machine.writeText(prepared.sessionFile, prepared.text, signal);
    return {
      name: `${WORKER_TOOL}-${makeWorkerId()}`, sessionFile: prepared.sessionFile, sessionId: prepared.sessionId, cwd, title, ...machine.on && { on: machine.on },
      ...remote && { remote: formatRemoteLocation(remote) },
      args: modelCliArgs(model, thinkingLevel),
      model: { provider: model.provider, id: model.id }, thinkingLevel,
    };
  }

  // Results are held while a self_compact handoff is pending: its tool result must stay the leaf until compaction.
  let handoff = false;
  let closed = false;
  const held: Array<Parameters<ExtensionAPI["sendMessage"]>[0]> = [];
  const runs = new Set<Promise<unknown>>();
  const deliver = (message: Parameters<ExtensionAPI["sendMessage"]>[0]): void => {
    if (handoff) held.push(message);
    else pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });
  };
  const unsubscribe = pi.events.on(SELF_COMPACT_HANDOFF_EVENT, (data) => {
    handoff = (data as SelfCompactHandoff).state === "pending";
    if (!handoff) for (const message of held.splice(0)) deliver(message);
  });
  const showCount = (ctx: ExtensionContext): void => ctx.ui.setStatus("background-workers", background.size ? `workers: ${background.size}` : undefined);

  function startBackground(run: WorkerRun, worker: WorkerRecord, info: string, sessionCommand: string, details: Record<string, unknown>, ctx: ExtensionContext): void {
    const controller = new AbortController();
    background.set(worker.name, controller);
    showCount(ctx);
    let waiting = false;
    const result = settle(runWorkerResult(run, {
      signal: controller.signal,
      onUpdate: (update) => {
        const now = update.details?.status === "waiting";
        if (now && !waiting) ctx.ui.notify(update.content.map((block) => block.type === "text" ? block.text : "").join("\n").split("\n\n")[0]!, "warning");
        waiting = now;
      },
    }), worker, info, sessionCommand, details).then(
      (settled) => ({ text: settled.content[0]!.text, details: settled.details }),
      (error: unknown) => ({ text: error instanceof Error ? error.message : String(error), details: { sessionCommand } }));
    const delivered = result.then(({ text, details: messageDetails }) => {
      background.delete(worker.name);
      if (closed) return;
      showCount(ctx);
      deliver({ customType: BACKGROUND_RESULT_MESSAGE, content: `Background worker ${worker.name} returned.\n\n${text}`, display: true, details: messageDetails });
    });
    runs.add(delivered);
    void delivered.finally(() => runs.delete(delivered));
  }

  // Pi replaces this extension instance on reload and session switches: end what it follows.
  pi.on("session_shutdown", async (event) => {
    closed = true;
    unsubscribe();
    if (event.reason !== "quit") {
      for (const name of background.keys()) {
        pi.sendMessage({ customType: BACKGROUND_RESULT_MESSAGE, content: `${stoppedNotice(name)} It ran in the background and was ended because Pi ${event.reason === "reload" ? "reloaded" : "left this session"}.`, display: true });
      }
    }
    for (const controller of background.values()) controller.abort(new Error("Pi left the session."));
    await Promise.allSettled(runs);
  });

  function register(): void {
    const ranked = ladder;
    const parameters = ranked ? Type.Object({
      ...doParams.properties,
      rank: Type.Optional(Type.Integer({
        minimum: ranked.firstRank, maximum: lastRank(ranked),
        description: "Minimum worker model rank. Select the first available model at this rank or higher. Omit to inherit the caller's model."
          + ` Use rank ${Math.max(ranked.firstRank, lastRank(ranked) - 1)} or higher (${ranked.models.slice(-2).join(", ")}) only when the user explicitly asks for it.`,
      })),
    }, { additionalProperties: false }) : doParams;
    pi.registerTool({
      name: WORKER_TOOL,
      label: "Do",
      ...codemodeEnabled ? {} : { exposure: "model-only" as const },
      description: DESCRIPTION
        + (codemodeEnabled ? ` Called from a script, a worker that is not fresh starts from the conversation before the script's call, not from the script's results.` : "")
        + (ranked ? ` Worker model ranks (weakest first): ${formatLadder(ranked)}. Omit rank to inherit the caller's model.` : ""),
      promptSnippet: "Run part of the task in a worker, from this conversation or fresh",
      promptGuidelines: [GUIDELINE, CONCURRENCY],
      parameters,
      outputSchema,
      executionMode: "parallel",
      prepareArguments(args) {
        // Pi can drop undeclared fields and coerce rank: refuse what would silently change the worker.
        if (typeof args === "object" && args !== null) {
          const record = args as Record<string, unknown>;
          for (const key of Object.keys(record)) {
            if (!Object.hasOwn(parameters.properties, key)) throw new Error(`do does not accept '${key}'.${key === "rank" ? " Configure /delegate-models first." : ""}`);
          }
          if (Object.hasOwn(record, "rank") && !Number.isInteger(record.rank)) throw new Error("do rank must be an integer.");
          if (Object.hasOwn(record, "folder") && record.fresh !== true) throw new Error("folder needs fresh: a worker from this conversation runs in this session's folder.");
          if (Object.hasOwn(record, "resume") && ["rank", "on", "fresh", "folder"].some((key) => Object.hasOwn(record, key))) {
            throw new Error("resume continues a stored worker with its own model, machine and folder; it cannot be combined with fresh, folder, rank or on.");
          }
        }
        return args as Params;
      },
      renderCall: (args) => renderCall(WORKER_TOOL, args as Record<string, unknown>),
      renderResult: renderWorkerResult,
      async execute(toolCallId, params: Params, signal, onUpdate, ctx) {
        const { hc, terminal } = requireHc();
        const stored = params.resume === undefined ? undefined : findWorkerRecord(ctx.sessionManager.getBranch(), params.resume);
        if (params.resume !== undefined && !stored) throw new Error(`Unknown worker '${params.resume}': none with that name was started on this conversation branch.`);
        const percent = ctx.getContextUsage()?.percent;
        if (!stored && !params.fresh && !warned && percent != null && percent > CONTEXT_WARNING_PERCENT) {
          warned = true;
          pi.appendEntry(CONTEXT_WARNING_ENTRY, {});
          const text = `do not started: this conversation uses ${percent.toFixed(1)}% of the context window. Retry do to proceed, or use do with fresh and a complete brief. This warning is shown once per conversation branch.`;
          return { content: [{ type: "text", text }], details: { contextPercent: percent }, structuredContent: { state: "not_started", result: text } satisfies Output };
        }
        if (stored) {
          const running = await hcTerminals(hc, { phi: "worker", "phi.name": stored.name }, signal);
          const live = running.find((candidate) => candidate.state === "live");
          if (live) throw new Error(`Worker ${stored.name} still runs in ${live.address}; let it finish or end it before resuming.`);
        }
        const worker = stored ?? await newWorker(toolCallId, params, ctx, hc, signal);
        pi.appendEntry(WORKER_ENTRY, worker);
        const info = `Worker ${worker.name}. Worker model: ${modelLabel(worker.model)}; thinking: ${worker.thinkingLevel}.${worker.on ? ` Runs on ${worker.on}.` : ""}${worker.remote ? ` Tools run on ${worker.remote} over SSH.` : ""}`;
        const sessionCommand = resumeCommand(worker.sessionFile, worker.on, worker.remote);
        let run: WorkerRun;
        try {
          const machine = await machineFor(hc, worker.on, signal);
          const id = makeWorkerId();
          const artifactDir = await machine.tempDir("phi-worker-", signal);
          const tools = [...new Set([...pi.getActiveTools(), "do"])];
          const opening = stored
            ? "Continue your existing work in this conversation, following the task below. Use nested do calls only for genuinely separate subtasks; do not forward the whole assignment."
            : !params.fresh
              ? "Complete the task below using the existing conversation. Use nested do calls only for genuinely separate subtasks; do not forward the whole assignment."
              : "";
          const prompt = workerPrompt([opening, SCOPE_RULE,
            tools.includes("self_compact") ? "Use self_compact only when substantial work remains; never to wrap up." : "",
            "Task:", params.task].filter(Boolean).join("\n\n"));
          const request: WorkerRequest = { id, prompt, tools, model: worker.model, thinkingLevel: worker.thinkingLevel };
          await machine.writeText(artifact(artifactDir, "request.json"), JSON.stringify(request), signal);
          run = {
            hc, parent: terminal, machine, id, name: worker.name, title: worker.title, cwd: worker.cwd, sessionFile: worker.sessionFile,
            args: worker.args, artifactDir, prompt,
            env: { ...childEnvironment(machine.on === undefined), ...worker.remote && { [REMOTE_ENV]: worker.remote } },
          };
        } catch (error) {
          throw new Error(failureText(worker.name, sessionCommand, info, error));
        }
        const details = { name: worker.name, cwd: worker.cwd, on: worker.on, remote: worker.remote, sessionFile: worker.sessionFile, artifactDir: run.artifactDir, model: worker.model, thinkingLevel: worker.thinkingLevel, ...params.rank !== undefined && { rank: params.rank } };
        if (params.background) {
          startBackground(run, worker, info, sessionCommand, details, ctx);
          const text = `${info}\nStarted in the background. Its result arrives as a message; if you need it before you can continue, end your turn.`;
          return { content: [{ type: "text", text }], details: { ...details, sessionCommand }, structuredContent: output("started", { result: text }, worker) };
        }
        return settle(runWorkerResult(run, {
          signal,
          onUpdate: onUpdate && ((update) => onUpdate({
            ...update, content: [{ type: "text", text: info }, ...update.content],
            details: { ...update.details, sessionCommand },
          })),
        }), worker, info, sessionCommand, details);
      },
    });
  }

  function reregister(): void {
    const active = pi.getActiveTools();
    register();
    pi.setActiveTools(active);
  }
  register();
  const models = createModelLadder(pi, (next) => { ladder = next; reregister(); });
  const codemode = createCodemodeToggle(pi, (enabled) => { codemodeEnabled = enabled; reregister(); });
}
