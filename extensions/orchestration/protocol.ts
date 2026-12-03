// The files a parent and its worker share in the worker's artifact directory, on the worker's machine:
// request.json (parent → worker), status.json and result.json (worker → parent), result.md and
// retrospective.md (for people). The worker finds the directory in PHI_WORKER.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const WORKER_ENV = "PHI_WORKER";
export const NESTING_ENV = "PI_NESTED";
export const MAX_NESTING_DEPTH = 4;

export const WORKER_TOOLS = ["do", "microdo", "delegate", "fresh_look"] as const;
export type WorkerTool = (typeof WORKER_TOOLS)[number];
/** What a worker starts from: the parent's conversation, the project's instructions, or nothing. */
export const WORKER_CONTEXT = { do: "inherit", microdo: "inherit", delegate: "project", fresh_look: "clean" } as const satisfies Record<WorkerTool, string>;

export type ThinkingLevel = NonNullable<ExtensionContext["thinkingLevel"]>;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface WorkerRequest {
  id: string;
  /** The exact first prompt; the worker applies model, thinking and tools when it arrives. */
  prompt: string;
  /** The parent's active tools, in order (with `do`): an inheriting worker's requests then extend the parent's. */
  tools: string[];
  model: { provider: string; id: string };
  thinkingLevel: ThinkingLevel;
  /** Brief requests finish on the main result; ordinary ones add a retrospective. */
  resultPolicy: "brief" | "retrospective";
}

/** Something a human did in the worker, and how many model messages it had sent by then. */
export interface WorkerGuidance {
  position: number;
  text: string;
}

export interface WorkerResult {
  id: string;
  result: string;
  retrospective?: string;
  guidance?: WorkerGuidance[];
  /** Model messages this request sent; the scale of guidance positions. */
  modelMessages?: number;
  isError?: boolean;
  timestamp: string;
}

export interface WorkerStatus {
  id: string;
  state: "running" | "waiting" | "retrospective" | "closed";
  /** Why a stopped worker waits for a human. */
  waitingReason?: string;
  /** A provider's scheduled quota retry, epoch milliseconds. */
  retryAt?: number;
  updatedAt: string;
}

export const artifact = (dir: string, name: "request.json" | "result.json" | "status.json" | "result.md" | "retrospective.md"): string => `${dir}/${name}`;

const MAIN_PROMPT = "Complete the worker task and return only the parent-facing result or blocker.";
const BRIEF_PROMPT = [
  "Complete this bounded task autonomously to the best of your ability using the inherited conversation and available tools.",
  "Stay within scope; report a blocker rather than guessing missing requirements. Do not forward the whole assignment to another worker.",
  "Return only the parent-facing report, at most three sentences covering the outcome, verification, and any blocker.",
].join("\n");
export const RETROSPECTIVE_PROMPT = [
  "The main result has already been saved for the parent. Do not repeat it, do not continue the task, and do not call tools.",
  "Return only substantial observations you noticed outside the task, or important details not included in the main result, that are worth preserving.",
  "If there is nothing substantial, return exactly: everything was ok",
].join("\n");
export const SCOPE_RULE =
  "The task's scope is the requirement. Simplicity rules govern what you add beyond it, not what was asked for: do not narrow a requested general design because it has few or no current consumers. Raise a narrower alternative only if it removes substantial mechanism, as one line after doing the task as asked.";

/** The worker's first prompt. It starts with a letter, so Pi's CLI never reads it as a flag or `@file`. */
export function workerPrompt(policy: WorkerRequest["resultPolicy"], body: string): string {
  return `${policy === "brief" ? BRIEF_PROMPT : MAIN_PROMPT}\n\n${body}`;
}

export const makeWorkerId = (): string => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export function parseRequest(raw: string): WorkerRequest {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.prompt !== "string"
    || !Array.isArray(value.tools) || !value.tools.every((tool) => typeof tool === "string")
    || !isRecord(value.model) || typeof value.model.provider !== "string" || typeof value.model.id !== "string"
    || typeof value.thinkingLevel !== "string" || !THINKING_LEVELS.includes(value.thinkingLevel)
    || (value.resultPolicy !== "brief" && value.resultPolicy !== "retrospective")) throw new Error("Invalid worker request");
  return value as unknown as WorkerRequest;
}

export function parseResult(raw: string, id: string): WorkerResult {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || typeof value.result !== "string" || typeof value.timestamp !== "string"
    || (value.retrospective !== undefined && typeof value.retrospective !== "string")
    || (value.guidance !== undefined && !(Array.isArray(value.guidance)
      && value.guidance.every((item) => isRecord(item) && typeof item.position === "number" && typeof item.text === "string")))) {
    throw new Error("Invalid worker result");
  }
  if (value.id !== id) throw new Error(`Worker result belongs to request ${String(value.id)}, not ${id}`);
  return value as unknown as WorkerResult;
}

export function parseStatus(raw: string | undefined, id: string): WorkerStatus | undefined {
  if (raw === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) && value.id === id && typeof value.state === "string" ? value as unknown as WorkerStatus : undefined;
  } catch {
    return undefined; // replaced while read; the next poll gets it
  }
}

/** Leads with what a human did, so the parent can judge whether the result finishes the task. */
export function formatResult(result: WorkerResult): string {
  const guidance = result.guidance?.length ? [
    `> User guidance: what a human did in this worker. [n] counts the model messages it had sent by then, of ${result.modelMessages ?? "unknown"}. If the result below does not finish the task, continue the worker with do resume.`,
    ...result.guidance.map(({ position, text }) => `[${position}] ${text.trim().replaceAll("\n", "\n    ")}`),
    "",
    "",
  ].join("\n") : "";
  if (result.retrospective === undefined) return `${guidance}${result.result}`;
  return `${guidance}${result.result.trimEnd()}\n\n---\n\nRetrospective:\n${result.retrospective}`;
}

export function formatRetryTime(retryAt: number): string {
  return new Date(retryAt).toLocaleString(undefined, {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false, timeZoneName: "longOffset",
  });
}
