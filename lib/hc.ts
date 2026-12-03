// JSON-RPC client of a herdr-core (hc) socket: one newline-delimited request per connection.
// Never the `hc` CLI, which starts a stopped core by itself; a lost reply is an uncertain outcome.
import { randomUUID } from "node:crypto";
import * as net from "node:net";

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const RESPONSE_LIMIT = 16 * 1024 * 1024;

/** A refusal the core answered, with its stable `kind` (`not_found`, `blocked`, `unavailable`, ...). */
export class HcError extends Error {
  readonly kind: string;
  constructor(kind: string, message: string) {
    super(message);
    this.name = "HcError";
    this.kind = kind;
  }
}

export const isHcError = (error: unknown, ...kinds: string[]): error is HcError =>
  error instanceof HcError && (kinds.length === 0 || kinds.includes(error.kind));

/** A program's own word for what it does (OSC 7501). */
export interface HcStatus {
  state: "idle" | "working" | "done" | "blocked" | "error" | string;
  app?: string;
  kind?: string | null;
  msg?: string;
  title?: string;
}

export interface HcTerminal {
  address: string;
  argv: string[];
  cwd: string;
  state: "live" | "finished";
  name?: string | null;
  labels: Record<string, string>;
  parent?: string | null;
  pid?: number | null;
  exit_code?: number | null;
  signal?: number | null;
  reason?: string | null;
  status?: HcStatus | null;
  turn?: number;
  title?: string;
  created_ms: number;
  finished_ms?: number | null;
}

export interface HcWaitResult {
  terminal: string;
  ended: boolean;
  reason: string;
  status?: string | null;
  exit_code?: number | null;
  turn: number;
  children?: HcWaitResult[];
}

export interface HcMachine {
  name: string;
  host: string;
  target: string;
  state: string;
  version: string;
}

export interface HcExecResult {
  code: number | null;
  signal?: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
}

export interface HcCallOptions {
  signal?: AbortSignal;
  /** Must exceed any wait the core performs for the call (terminal.run waits up to 10 s for its spawn). */
  timeoutMs?: number;
}

export interface Hc {
  readonly socket: string;
  call<T = JsonObject>(method: string, params: JsonObject, options?: HcCallOptions): Promise<T>;
}

export function hcClient(socket: string): Hc {
  return {
    socket,
    call<T>(method: string, params: JsonObject, options: HcCallOptions = {}): Promise<T> {
      const { signal, timeoutMs = 15_000 } = options;
      signal?.throwIfAborted();
      const id = randomUUID();
      return new Promise<T>((resolve, reject) => {
        const client = net.createConnection(socket);
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const settle = (error: unknown, value?: T): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          client.destroy();
          if (error) reject(error);
          else resolve(value as T);
        };
        const abort = (): void => settle(signal?.reason ?? new Error(`hc ${method} cancelled; outcome uncertain`));
        const timer = setTimeout(() => settle(new Error(`hc ${method} timed out; outcome uncertain`)), timeoutMs);
        signal?.addEventListener("abort", abort, { once: true });
        client.once("error", (error) => settle(new Error(`hc socket ${socket}: ${error.message}`)));
        client.once("end", () => settle(new Error(`hc closed the connection before answering ${method}`)));
        client.once("connect", () => client.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`));
        client.on("data", (chunk: Buffer) => {
          const end = chunk.indexOf(10);
          const part = end < 0 ? chunk : chunk.subarray(0, end);
          size += part.length;
          if (size > RESPONSE_LIMIT) return settle(new Error(`hc answer to ${method} exceeds ${RESPONSE_LIMIT} bytes`));
          chunks.push(part);
          if (end < 0) return;
          try {
            const response: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!isObject(response) || response.id !== id) throw new Error(`hc answered ${method} with another request's id`);
            if (isObject(response.error)) {
              const data = isObject(response.error.data) ? response.error.data : {};
              throw new HcError(typeof data.kind === "string" ? data.kind : "error", String(response.error.message ?? "hc error"));
            }
            settle(undefined, response.result as T);
          } catch (error) {
            settle(error);
          }
        });
      });
    },
  };
}

/** The hc terminal this process runs in, from the variables hc sets in each terminal. */
export interface HcPlace {
  hc: Hc;
  /** This terminal's address on its own core, such as `t7`. */
  terminal: string;
}

export function hcPlace(env: NodeJS.ProcessEnv = process.env): HcPlace | undefined {
  const socket = env.HC_TERMINAL_SOCKET;
  const terminal = env.HC_TERMINAL_ID;
  if (!socket || !terminal) return undefined;
  return { hc: hcClient(socket), terminal };
}

/** Run a program to its end on this machine (`on` undefined) or an added one. */
export async function hcExec(hc: Hc, options: {
  argv: string[];
  on?: string;
  cwd?: string;
  env?: Record<string, string>;
  input?: string | Buffer;
  timeoutSeconds?: number;
  signal?: AbortSignal;
}): Promise<HcExecResult> {
  const timeout = options.timeoutSeconds ?? 60;
  const result = await hc.call<{ code?: number | null; signal?: number | null; stdout: string; stderr: string; timed_out: boolean }>("machine.exec", {
    argv: options.argv,
    ...options.on !== undefined && { on: options.on },
    ...options.cwd !== undefined && { cwd: options.cwd },
    ...options.env !== undefined && { env: options.env },
    ...options.input !== undefined && { input: Buffer.from(options.input).toString("base64") },
    timeout,
  }, { signal: options.signal, timeoutMs: timeout * 1000 + 15_000 });
  return {
    code: result.code ?? null,
    signal: result.signal ?? null,
    stdout: Buffer.from(result.stdout, "base64"),
    stderr: Buffer.from(result.stderr, "base64").toString("utf8"),
    timedOut: result.timed_out,
  };
}

/** Machines added to this core; `connected` ones accept terminals and files. */
export async function hcMachines(hc: Hc, signal?: AbortSignal): Promise<HcMachine[]> {
  return (await hc.call<{ machines: HcMachine[] }>("machine.list", {}, { signal })).machines;
}

/** One terminal, or undefined once it is removed. */
export async function hcTerminal(hc: Hc, terminal: string, signal?: AbortSignal): Promise<HcTerminal | undefined> {
  try {
    return await hc.call<HcTerminal>("terminal.get", { terminal }, { signal });
  } catch (error) {
    if (isHcError(error, "not_found", "machine_unknown")) return undefined;
    throw error;
  }
}

/** Terminals with all these labels, on this machine and every connected one. */
export async function hcTerminals(hc: Hc, labels: Record<string, string>, signal?: AbortSignal): Promise<HcTerminal[]> {
  return (await hc.call<{ terminals: HcTerminal[] }>("terminal.list", { all: true, labels }, { signal })).terminals;
}

/** End a terminal's program; a terminal that already ended or went is not an error. */
export async function hcKill(hc: Hc, terminal: string, signal?: AbortSignal): Promise<void> {
  try {
    await hc.call("terminal.kill", { terminal }, { signal });
  } catch (error) {
    if (!isHcError(error, "not_found", "machine_unknown", "finished")) throw error;
  }
}

/** Forget a finished terminal's record; a missing one is not an error. */
export async function hcRemove(hc: Hc, terminal: string, signal?: AbortSignal): Promise<void> {
  try {
    await hc.call("terminal.rm", { terminal }, { signal });
  } catch (error) {
    if (!isHcError(error, "not_found", "machine_unknown")) throw error;
  }
}
