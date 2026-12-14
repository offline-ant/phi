// The worker side: active only in a Pi started with PHI_WORKER (its artifact directory). The first prompt
// applies the request's model, thinking and tools; the final reply, given once its own background workers
// returned, becomes result.json (after a retrospective for ordinary requests), and the worker shuts down.
// A run that fails waits for a human.
import * as fs from "node:fs";
import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ERROR_CLAIM_EVENT, ERROR_CONTINUE_EVENT, SELF_COMPACT_HANDOFF_EVENT, type ErrorClaim, type ErrorContinue, type SelfCompactHandoff } from "../../lib/events.ts";
import { artifact, parseRequest, RETROSPECTIVE_PROMPT, WORKER_ENV, WORKER_TOOL, formatRetryTime, type WorkerGuidance, type WorkerRequest, type WorkerResult, type WorkerStatus } from "./protocol.ts";

// Public provider hooks, see docs/orchestration.md.
const RECOVERY_POLICY_EVENT = "pi-provider:recovery-policy";
const RECOVERY_STATUS_EVENT = "pi-provider:recovery-status";
const FORWARDING_WARNING = "This is an automated warning heuristic. You are in a worker frame. Do not simply forward the entire task; investigate it and/or split it into a distinct subtask. Continue working, and retry the worker call if this warning was triggered in error.";

type Assistant = Extract<AgentEndEvent["messages"][number], { role: "assistant" }>;

interface Active {
  request: WorkerRequest;
  ctx: ExtensionContext;
  phase: "result" | "retrospective";
  tookAction: boolean;
  mainResult?: string;
  /** Latest assistant text of this request, never the inherited conversation's. */
  latestReply?: string;
  modelMessages: number;
  guidance: WorkerGuidance[];
  pendingFailure?: string;
  pendingCompaction?: string;
  waitingReason?: string;
  retryAt?: number;
  /** /worker-return owns completion; lifecycle events must not act. */
  returning: boolean;
}

const assistantText = (message: Assistant): string | undefined =>
  message.content.filter((item) => item.type === "text").map((item) => item.text).join("").trim() || undefined;
const failureText = (message: Assistant): string =>
  message.errorMessage?.trim() || assistantText(message) || `Assistant stopped with reason '${message.stopReason}' before a final worker result.`;

function writeJson(file: string, value: unknown, exclusive = false): void {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  if (exclusive) {
    try { fs.linkSync(temporary, file); }
    finally { fs.rmSync(temporary, { force: true }); }
  } else fs.renameSync(temporary, file);
}

/** `background` holds this Pi's background workers whose results are not delivered yet. */
export default function workerFrame(pi: ExtensionAPI, background: ReadonlyMap<string, unknown> = new Map()): void {
  const dir = process.env[WORKER_ENV];
  if (!dir) return;
  let pending: WorkerRequest | undefined;
  let active: Active | undefined;
  let finished = false;

  function writeStatus(current: Active): void {
    const state: WorkerStatus["state"] = current.waitingReason !== undefined ? "waiting" : current.phase === "result" ? "running" : "retrospective";
    writeJson(artifact(dir!, "status.json"), {
      id: current.request.id, state, updatedAt: new Date().toISOString(),
      ...current.waitingReason !== undefined && { waitingReason: current.waitingReason },
      ...current.retryAt !== undefined && { retryAt: current.retryAt },
    } satisfies WorkerStatus);
  }

  function refreshUi(ctx: ExtensionContext): void {
    if (!active) {
      ctx.ui.setStatus("worker", undefined);
      ctx.ui.setWidget("worker", undefined);
      return;
    }
    if (active.waitingReason !== undefined) {
      ctx.ui.setStatus("worker", ctx.ui.theme.fg("warning", "worker:waiting"));
      ctx.ui.setWidget("worker", ["Worker is waiting for you.", active.waitingReason,
        "Type a message to continue it; its final reply goes to the parent.", "Use /worker-return [text] to hand back now."]);
    } else if (active.retryAt !== undefined) {
      ctx.ui.setStatus("worker", ctx.ui.theme.fg("warning", "worker:quota-wait"));
      ctx.ui.setWidget("worker", [`Waiting for provider quota; retry at ${formatRetryTime(active.retryAt)}.`, "Escape cancels the retry. No tools are replayed."]);
    } else {
      ctx.ui.setStatus("worker", ctx.ui.theme.fg("accent", active.phase === "result" ? "worker:running" : "worker:retrospective"));
      ctx.ui.setWidget("worker", undefined);
    }
  }

  function publishRecoveryPolicy(): void {
    if (active?.phase === "retrospective") active.retryAt = undefined;
    pi.events.emit(RECOVERY_POLICY_EVENT, { allowed: active?.phase !== "retrospective" });
  }

  function complete(current: Active, result: string, isError = false, retrospective?: string): void {
    fs.writeFileSync(artifact(dir!, "result.md"), result, { mode: 0o600 });
    if (retrospective !== undefined) fs.writeFileSync(artifact(dir!, "retrospective.md"), retrospective, { mode: 0o600 });
    writeJson(artifact(dir!, "result.json"), {
      id: current.request.id, result, ...retrospective !== undefined && { retrospective },
      ...current.guidance.length > 0 && { guidance: current.guidance, modelMessages: current.modelMessages },
      ...isError && { isError }, timestamp: new Date().toISOString(),
    } satisfies WorkerResult, true);
    writeJson(artifact(dir!, "status.json"), { id: current.request.id, state: "closed", updatedAt: new Date().toISOString() } satisfies WorkerStatus);
    finished = true;
    active = undefined;
    publishRecoveryPolicy();
    refreshUi(current.ctx);
    current.ctx.shutdown();
  }

  function enterWaiting(current: Active, reason: string): void {
    current.waitingReason = reason;
    writeStatus(current);
    refreshUi(current.ctx);
    current.ctx.ui.notify(`${reason} The worker is waiting for you: type a message to continue it, or use /worker-return [text] to hand back now.`, "warning");
  }

  function settleFailure(current: Active): void {
    if (current.returning || current.pendingFailure === undefined || finished) return;
    const failure = current.pendingFailure;
    current.pendingFailure = undefined;
    if (current.phase === "retrospective") complete(current, current.mainResult ?? "", false, `retrospective unavailable: the run ended without a result. ${failure}`);
    else enterWaiting(current, `Worker run ended without a result: ${failure}`);
  }

  async function start(ctx: ExtensionContext, request: WorkerRequest): Promise<boolean> {
    const current: Active = { request, ctx, phase: "result", tookAction: false, modelMessages: 0, guidance: [], returning: false };
    active = current;
    try {
      const model = ctx.modelRegistry.find(request.model.provider, request.model.id);
      if (!model || !(await pi.setModel(model))) throw new Error(`Worker model unavailable: ${request.model.provider}/${request.model.id}`);
      pi.setThinkingLevel(request.thinkingLevel);
      // Pi appends newly active tools; clear first so the worker has the parent's exact order (and prompt cache).
      const available = new Set(pi.getAllTools().map((tool) => tool.name));
      pi.setActiveTools([]);
      pi.setActiveTools(request.tools.filter((tool) => available.has(tool)));
      publishRecoveryPolicy();
      writeStatus(current);
      refreshUi(ctx);
      return true;
    } catch (error) {
      const message = `Could not start worker request: ${error instanceof Error ? error.message : String(error)}`;
      ctx.ui.notify(message, "error");
      complete(current, message, true);
      return false;
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    refreshUi(ctx);
    if (active || finished || pending) return;
    if (fs.existsSync(artifact(dir, "result.json"))) return ctx.ui.notify("This worker request already has a result.", "warning");
    try { pending = parseRequest(fs.readFileSync(artifact(dir, "request.json"), "utf8")); }
    catch (error) { ctx.ui.notify(`Could not read the worker request in ${dir}: ${error instanceof Error ? error.message : String(error)}`, "error"); }
  });

  pi.on("input", async (event, ctx) => {
    if (pending && event.text === pending.prompt) {
      const request = pending;
      pending = undefined;
      return { action: await start(ctx, request) ? "continue" : "handled" };
    }
    if (active && event.source !== "extension") active.guidance.push({ position: active.modelMessages, text: event.text });
    return { action: "continue" };
  });

  pi.on("agent_start", async () => {
    if (!active || active.waitingReason === undefined) return;
    active.waitingReason = undefined;
    writeStatus(active);
    refreshUi(active.ctx);
  });

  pi.on("message_end", async (event) => {
    if (!active || event.message.role !== "assistant") return;
    active.modelMessages++;
    active.latestReply = assistantText(event.message) ?? active.latestReply;
  });

  pi.on("tool_call", async (event) => {
    if (!active || active.phase !== "result" || active.tookAction) return undefined;
    active.tookAction = true;
    // A worker's first action is not to forward its whole assignment to another worker.
    if (event.toolName === WORKER_TOOL) {
      return { block: true, reason: FORWARDING_WARNING };
    }
    return undefined;
  });

  pi.on("turn_end", async () => { if (active) writeStatus(active); });

  pi.on("agent_end", async (event) => {
    const current = active;
    if (!current || current.returning || finished) return;
    const message = event.messages.findLast((item): item is Assistant => item.role === "assistant");
    const handoff = current.pendingCompaction;
    if (handoff && message?.stopReason === "toolUse" && message.content.some((block) => block.type === "toolCall" && block.id === handoff)
      && event.messages.some((item) => item.role === "toolResult" && item.toolCallId === handoff && !item.isError)) {
      current.pendingFailure = undefined;
      return;
    }
    current.pendingCompaction = undefined;
    // A terminating tool batch can end a run without text; decide at agent_settled.
    if (!message || message.stopReason === "toolUse") {
      current.pendingFailure = message ? "Worker stopped after a tool batch without final result text." : "Worker stopped without an assistant message.";
      return;
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      current.pendingFailure = failureText(message);
      return;
    }
    current.pendingFailure = undefined;
    // A reply while background workers run is not the result: each result starts another run.
    if (current.phase === "result" && message.stopReason === "stop" && background.size > 0) return;
    if (current.phase === "retrospective") {
      complete(current, current.mainResult ?? "", false, message.stopReason === "stop"
        ? assistantText(message) ?? "retrospective unavailable: no retrospective text."
        : `retrospective unavailable: stopped with reason '${message.stopReason}'. ${failureText(message)}`);
      return;
    }
    if (message.stopReason !== "stop") return complete(current, failureText(message), true);
    const result = assistantText(message);
    if (!result) return complete(current, "Worker stopped without final result text.", true);
    current.mainResult = result;
    current.phase = "retrospective";
    publishRecoveryPolicy();
    fs.writeFileSync(artifact(dir, "result.md"), result, { mode: 0o600 });
    writeStatus(current);
    refreshUi(current.ctx);
    pi.sendUserMessage(RETROSPECTIVE_PROMPT, { deliverAs: "followUp" });
  });

  pi.on("agent_settled", async () => { if (active) settleFailure(active); });

  pi.registerCommand("worker-return", {
    description: "Hand back to the parent now, stopping any current work and skipping the retrospective. Usage: /worker-return [text]",
    async handler(args, ctx) {
      const current = active;
      if (!current) return ctx.ui.notify("No active worker request to return.", "warning");
      if (current.returning) return ctx.ui.notify("The worker is already returning.", "warning");
      const text = args.trim().replace(/^(["'])([\s\S]*)\1$/, "$2") || undefined;
      const result = current.mainResult ?? text ?? current.latestReply;
      if (result === undefined) return ctx.ui.notify("Nothing to return yet. Use /worker-return <text> to hand back a message.", "warning");
      current.returning = true;
      try {
        if (!ctx.isIdle()) await ctx.abort();
        await ctx.waitForIdle();
      } catch (error) {
        current.returning = false;
        throw error;
      }
      if (active !== current) return;
      if (current.mainResult === undefined) {
        current.guidance.push({ position: current.modelMessages, text: "Handed back early with /worker-return; the worker did not finish on its own." });
      }
      complete(current, result, false, current.mainResult === undefined ? undefined : text);
    },
  });

  const unsubscribers = [
    pi.events.on(SELF_COMPACT_HANDOFF_EVENT, (data) => {
      const handoff = data as SelfCompactHandoff;
      if (!active) return;
      if (handoff.state === "pending") active.pendingCompaction = handoff.toolCallId;
      else if (active.pendingCompaction === handoff.toolCallId) {
        active.pendingCompaction = undefined;
        if (handoff.state === "failed") {
          active.pendingFailure = handoff.reason;
          settleFailure(active); // compaction callbacks run after agent_settled
        }
      }
    }),
    pi.events.on(RECOVERY_STATUS_EVENT, (data) => {
      const current = active;
      if (!current || current.phase !== "result" || typeof data !== "object" || data === null) return;
      const { sessionId, retryAt } = data as { sessionId?: unknown; retryAt?: unknown };
      if (sessionId !== current.ctx.sessionManager.getSessionId()) return;
      if (retryAt !== undefined && (typeof retryAt !== "number" || !Number.isSafeInteger(retryAt) || retryAt <= 0)) return;
      current.retryAt = retryAt as number | undefined;
      writeStatus(current);
      refreshUi(current.ctx);
    }),
    // Only the main task may ask the user about a failed run; a retrospective or a return finishes it.
    pi.events.on(ERROR_CLAIM_EVENT, (data) => {
      if (active && (active.phase !== "result" || active.returning)) (data as ErrorClaim).claimed = true;
    }),
    // A dialog's answer is human input, though Pi sees it with extension source.
    pi.events.on(ERROR_CONTINUE_EVENT, (data) => {
      active?.guidance.push({ position: active.modelMessages, text: (data as ErrorContinue).text });
    }),
  ];

  pi.on("session_shutdown", () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    if (active) {
      active.retryAt = undefined;
      writeStatus(active);
      active = undefined;
    }
    publishRecoveryPolicy();
  });
}
