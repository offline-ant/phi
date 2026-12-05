// do, microdo and delegate: one implementation, each worker a Pi in an hc terminal.
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { hcTerminals } from "../../lib/hc.ts";
import { REMOTE_ENV } from "../../lib/remote.ts";
import { machineFor } from "./machine.ts";
import { createCodemodeToggle, createModelLadder, formatLadder, lastRank, modelCliArgs, modelLabel, type ModelLadder } from "./models.ts";
import { childEnvironment, requireHc } from "./place.ts";
import { artifact, formatResult, makeWorkerId, SCOPE_RULE, WORKER_CONTEXT, WORKER_TOOLS, workerPrompt, type ThinkingLevel, type WorkerRequest, type WorkerResult, type WorkerTool } from "./protocol.ts";
import { childRemoteLocation, formatRemoteLocation } from "./remote-session.ts";
import { renderCall, renderWorkerResult } from "./render.ts";
import { resumeCommand, runWorkerResult, WorkerResultError } from "./runner.ts";
import { childSessionDir, prepareSession, preCallLeafId, workerEntries } from "./session.ts";
import { workerTitle } from "./title.ts";

/** Persisted on the parent's branch at each start: everything `do({resume})` needs. */
export const WORKER_ENTRY = "phi:worker";
export interface WorkerRecord {
  name: string;
  tool: WorkerTool;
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

const CONTEXT_WARNING_ENTRY = "phi:worker-context-warning";
const CONTEXT_WARNING_PERCENT = 90;

const onParam = Type.Optional(Type.String({ minLength: 1, description: "Run the worker on this hc machine (hc machine ls): its Pi, session and tools run there. Default: this machine." }));
const doParams = Type.Object({
  task: Type.String({ minLength: 1, description: "Goal, scope, and desired result. Do not repeat established context." }),
  resume: Type.Optional(Type.String({ minLength: 1, description: "Continue this stopped worker from this conversation, by name (for example do-abc123), instead of starting a new one. Cannot be combined with on or rank." })),
  on: onParam,
}, { additionalProperties: false });
const microdoParams = Type.Object({
  task: Type.String({ minLength: 1, description: "Short action and target. The worker is a fork that already knows this conversation, so skip the handoff brief." }),
}, { additionalProperties: false });
const delegateParams = Type.Object({
  task: Type.String({ minLength: 1, description: "Complete brief: requirements, relevant context, and desired result." }),
  folder: Type.Optional(Type.String({ description: "Working directory; defaults to the current one. A path on the worker's machine, or on this session's SSH host when its tools run there." })),
  on: onParam,
}, { additionalProperties: false });

const outputSchema = Type.Object({
  state: Type.Union([Type.Literal("finished"), Type.Literal("failed"), Type.Literal("not_started")], { description: "not_started: the one-time context warning; retry to proceed." }),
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
type Params = { task: string; resume?: string; folder?: string; on?: string; rank?: number };

const GUIDANCE: Record<WorkerTool, { label: string; description: string; snippet: string; guideline?: string }> = {
  do: {
    label: "Do",
    description: "Execute part of the current task with this conversation's context. Give a brief goal; don't investigate merely to prepare the handoff. Pass resume to continue a stopped worker.",
    snippet: "Execute part of the current task with the conversation's context",
    guideline: "Prefer do for non-trivial investigation, verification, review, and implementation within the current task. Give a brief goal; use delegate only occasionally for large, fully specified standalone assignments. Handle trivial work directly, except small, self-contained side tasks suited to microdo.",
  },
  microdo: {
    label: "Microdo",
    description: "Complete a small, self-contained side task in a fork of this conversation. The worker knows everything you know, so give only a short action and target. Waits for completion; returns at most three sentences without a retrospective.",
    snippet: "Offload a small side task with a short action and target",
    guideline: "Use microdo immediately for a small, self-contained side task discovered during other work. Give only a short action and target; rely on inherited context rather than composing a handoff brief. Do not forward the whole assignment or use microdo when missing requirements need a longer explanation.",
  },
  delegate: {
    label: "Delegate",
    description: "Assign a large standalone task using the target directory's project instructions, without this conversation. Give a complete brief.",
    snippet: "Assign a large standalone task with a complete brief",
  },
};
// Not advertised to the model: an over-long microdo fails and points at do.
const MICRODO_MAX_TASK = 256;
const CONCURRENCY = "Batch independent do, microdo, and delegate calls; they run concurrently. Wait for results before dependent reads, edits, or checks. Workers share files, not each other's conversation.";

export function findWorkerRecord(branch: readonly SessionEntry[], name: string): WorkerRecord | undefined {
  const entry = branch.findLast((candidate) => candidate.type === "custom" && candidate.customType === WORKER_ENTRY && (candidate.data as WorkerRecord)?.name === name);
  return entry?.type === "custom" ? entry.data as WorkerRecord : undefined;
}

const stoppedNotice = (name: string): string => `Worker ${name} stopped. Its conversation is saved; continue it with do({resume: "${name}", task: "..."}).`;

function output(state: "finished" | "failed", result: WorkerResult, worker: WorkerRecord): Output {
  return {
    state, result: result.result, worker: worker.name, model: modelLabel(worker.model), thinking: worker.thinkingLevel,
    ...worker.on && { on: worker.on },
    ...worker.remote && { remote: worker.remote },
    ...result.retrospective !== undefined && { retrospective: result.retrospective },
    ...result.guidance?.length ? { guidance: result.guidance } : {},
  };
}

export default function workerTools(pi: ExtensionAPI): void {
  let warned = false;
  let ladder: ModelLadder | null = null;
  let codemodeEnabled = false;
  // Nested (codemode) calls have no transcript entry: follow Pi's parent links to the model-issued call.
  const origins = new Map<string, { toolName: string; toolCallId: string }>();
  pi.on("tool_call", (event, ctx) => {
    if ((WORKER_TOOLS as readonly string[]).includes(event.toolName) && !codemode.refresh(ctx) && event.parentToolCallId !== undefined) {
      return { block: true, reason: "Codemode delegation is disabled. Enable /codemode-delegate or call the worker tool directly." };
    }
    const origin = event.parentToolCallId === undefined ? { toolName: event.toolName, toolCallId: event.toolCallId } : origins.get(event.parentToolCallId);
    if (origin) origins.set(event.toolCallId, origin);
    return undefined;
  });
  pi.on("tool_execution_end", (event) => { origins.delete(event.toolCallId); });
  pi.on("agent_end", () => { origins.clear(); });

  const restoreWarning = (ctx: ExtensionContext): void => {
    warned = ctx.sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === CONTEXT_WARNING_ENTRY);
  };
  pi.on("session_start", async (_event, ctx) => restoreWarning(ctx));
  pi.on("session_tree", async (_event, ctx) => restoreWarning(ctx));

  async function newWorker(tool: WorkerTool, toolCallId: string, params: Params, ctx: ExtensionContext, hc: ReturnType<typeof requireHc>["hc"], signal?: AbortSignal): Promise<WorkerRecord> {
    const context = WORKER_CONTEXT[tool];
    if (context === "inherit" && params.folder !== undefined) throw new Error(`${tool} does not accept folder; use delegate for a standalone assignment in another directory.`);
    const model = models.resolve(ctx, params.rank);
    const thinkingLevel = clampThinkingLevel(model, pi.getThinkingLevel()) as ThinkingLevel;
    const machine = await machineFor(hc, params.on, signal);
    // A worker here inherits this session's SSH target; its folder is a path there.
    const remote = machine.on === undefined ? await childRemoteLocation(params.folder, signal) : undefined;
    const cwd = remote ? ctx.cwd : await machine.directory(params.folder, ctx.cwd, signal);
    const sessionDir = await childSessionDir(machine, cwd, ctx, signal);
    const title = workerTitle(params.task);
    let prepared;
    if (context === "inherit") {
      const origin = origins.get(toolCallId);
      if (!origin) throw new Error("Cannot identify the model-issued worker call.");
      const parentSession = ctx.sessionManager.getSessionFile();
      if (!parentSession) throw new Error(`This session is not persisted; cannot start ${tool}.`);
      prepared = prepareSession({
        cwd, sessionDir, parentSession, entries: ctx.sessionManager.getEntries(),
        leafId: preCallLeafId(ctx.sessionManager.getBranch(), origin.toolName, origin.toolCallId),
        extra: (session) => workerEntries(session, { tool, context, parentSession, task: params.task }, title),
      });
    } else {
      prepared = prepareSession({ cwd, sessionDir, extra: (session) => workerEntries(session, { tool, context, task: params.task }, title) });
    }
    await machine.writeText(prepared.sessionFile, prepared.text, signal);
    return {
      name: `${tool}-${makeWorkerId()}`, tool, sessionFile: prepared.sessionFile, sessionId: prepared.sessionId, cwd, title, ...machine.on && { on: machine.on },
      ...remote && { remote: formatRemoteLocation(remote) },
      args: modelCliArgs(model, thinkingLevel),
      model: { provider: model.provider, id: model.id }, thinkingLevel,
    };
  }

  function register(): void {
    for (const tool of WORKER_TOOLS) {
      const guidance = GUIDANCE[tool];
      const base = tool === "microdo" ? microdoParams : tool === "do" ? doParams : delegateParams;
      const ranked = tool === "microdo" ? null : ladder;
      const parameters = ranked ? Type.Object({
        ...base.properties,
        rank: Type.Optional(Type.Integer({
          minimum: ranked.firstRank, maximum: lastRank(ranked),
          description: "Minimum worker model rank. Select the first available model at this rank or higher. Omit to inherit the caller's model."
            + ` Use rank ${Math.max(ranked.firstRank, lastRank(ranked) - 1)} or higher (${ranked.models.slice(-2).join(", ")}) only when the user explicitly asks for it.`,
        })),
      }, { additionalProperties: false }) : base;
      pi.registerTool({
        name: tool,
        label: guidance.label,
        ...codemodeEnabled ? {} : { exposure: "model-only" as const },
        description: guidance.description + (ranked ? ` Worker model ranks (weakest first): ${formatLadder(ranked)}. Omit rank to inherit the caller's model.` : ""),
        promptSnippet: guidance.snippet,
        promptGuidelines: [...guidance.guideline ? [guidance.guideline] : [], CONCURRENCY,
          ...codemodeEnabled && WORKER_CONTEXT[tool] === "inherit" ? [`From codemode, ${tool} inherits the conversation before the outer tool call, not script-local results. Await workers and return or print their results.`] : []],
        parameters,
        outputSchema,
        executionMode: "parallel",
        prepareArguments(args) {
          // Pi can drop undeclared fields and coerce rank: refuse what would silently change the worker.
          if (typeof args === "object" && args !== null) {
            const record = args as Record<string, unknown>;
            for (const key of Object.keys(record)) {
              if (!Object.hasOwn(parameters.properties, key)) throw new Error(`${tool} does not accept '${key}'.${key === "rank" && tool !== "microdo" ? " Configure /delegate-models first." : ""}`);
            }
            if (tool === "microdo" && typeof record.task === "string" && record.task.length > MICRODO_MAX_TASK) {
              throw new Error(`microdo task is too long (${record.task.length} characters). microdo is for short side tasks the fork can act on from context alone; use do for work that needs a longer brief.`);
            }
            if (Object.hasOwn(record, "rank") && !Number.isInteger(record.rank)) throw new Error(`${tool} rank must be an integer.`);
            if (Object.hasOwn(record, "resume") && (Object.hasOwn(record, "rank") || Object.hasOwn(record, "on"))) {
              throw new Error("resume continues a stored worker with its own model and machine; it cannot be combined with rank or on.");
            }
          }
          return args as Params;
        },
        renderCall: (args) => renderCall(tool, args as Record<string, unknown>),
        renderResult: renderWorkerResult,
        async execute(toolCallId, params: Params, signal, onUpdate, ctx) {
          const { hc, terminal } = requireHc();
          const stored = params.resume === undefined ? undefined : findWorkerRecord(ctx.sessionManager.getBranch(), params.resume);
          if (params.resume !== undefined && !stored) throw new Error(`Unknown worker '${params.resume}': none with that name was started on this conversation branch.`);
          const percent = ctx.getContextUsage()?.percent;
          if (!stored && WORKER_CONTEXT[tool] === "inherit" && !warned && percent != null && percent > CONTEXT_WARNING_PERCENT) {
            warned = true;
            pi.appendEntry(CONTEXT_WARNING_ENTRY, {});
            const text = `${tool} not started: this conversation uses ${percent.toFixed(1)}% of the context window. Retry ${tool} to proceed, or use delegate with a complete brief. This warning is shown once per conversation branch.`;
            return { content: [{ type: "text", text }], details: { contextPercent: percent }, structuredContent: { state: "not_started", result: text } satisfies Output };
          }
          if (stored) {
            const running = await hcTerminals(hc, { phi: "worker", "phi.name": stored.name }, signal);
            const live = running.find((candidate) => candidate.state === "live");
            if (live) throw new Error(`Worker ${stored.name} still runs in ${live.address}; let it finish or end it before resuming.`);
          }
          const worker = stored ?? await newWorker(tool, toolCallId, params, ctx, hc, signal);
          pi.appendEntry(WORKER_ENTRY, worker);
          const policy: WorkerRequest["resultPolicy"] = worker.tool === "microdo" ? "brief" : "retrospective";
          const info = `Worker ${worker.name}. Worker model: ${modelLabel(worker.model)}; thinking: ${worker.thinkingLevel}.${worker.on ? ` Runs on ${worker.on}.` : ""}${worker.remote ? ` Tools run on ${worker.remote} over SSH.` : ""}`;
          const sessionCommand = resumeCommand(worker.sessionFile, worker.on, worker.remote);
          try {
            const machine = await machineFor(hc, worker.on, signal);
            const id = makeWorkerId();
            const artifactDir = await machine.tempDir("phi-worker-", signal);
            const tools = [...new Set([...pi.getActiveTools(), "do"])];
            const opening = stored
              ? "Continue your existing work in this conversation, following the task below. Use nested do calls only for genuinely separate subtasks; do not forward the whole assignment."
              : WORKER_CONTEXT[worker.tool] === "inherit"
                ? "Complete the task below using the existing conversation. Use nested do calls only for genuinely separate subtasks; do not forward the whole assignment."
                : "";
            const prompt = workerPrompt(policy, [opening, SCOPE_RULE,
              tools.includes("self_compact") ? "Use self_compact only when substantial work remains; never to wrap up." : "",
              "Task:", params.task].filter(Boolean).join("\n\n"));
            const request: WorkerRequest = { id, prompt, tools, model: worker.model, thinkingLevel: worker.thinkingLevel, resultPolicy: policy };
            await machine.writeText(artifact(artifactDir, "request.json"), JSON.stringify(request), signal);
            const result = await runWorkerResult({
              hc, parent: terminal, machine, id, name: worker.name, title: worker.title, cwd: worker.cwd, sessionFile: worker.sessionFile,
              args: worker.args, artifactDir, prompt,
              env: { ...childEnvironment(machine.on === undefined), ...worker.remote && { [REMOTE_ENV]: worker.remote } },
            }, {
              signal,
              onUpdate: onUpdate && ((update) => onUpdate({
                ...update, content: [{ type: "text", text: info }, ...update.content],
                details: { ...update.details, sessionCommand },
              })),
            });
            return {
              content: [{ type: "text", text: `${info}\n\n${formatResult(result)}` }],
              details: { name: worker.name, tool: worker.tool, cwd: worker.cwd, on: worker.on, remote: worker.remote, sessionFile: worker.sessionFile, artifactDir, model: worker.model, thinkingLevel: worker.thinkingLevel, ...params.rank !== undefined && { rank: params.rank }, sessionCommand, result },
              structuredContent: output("finished", result, worker),
            };
          } catch (error) {
            const text = `${stoppedNotice(worker.name)}\nTo reopen it yourself after it stopped: ${sessionCommand}\n\n${info}\n${error instanceof Error ? error.message : String(error)}`;
            if (error instanceof WorkerResultError) {
              return { content: [{ type: "text", text }], details: { result: error.result, sessionCommand }, isError: true, structuredContent: output("failed", error.result, worker) };
            }
            // Pi discards an error's details: the recovery call goes in its message.
            throw new Error(text);
          }
        },
      });
    }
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
