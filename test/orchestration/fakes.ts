// Test doubles: an hc JSON-RPC server on a private socket, and the slice of Pi's ExtensionAPI and
// ExtensionContext that orchestration uses.
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import backgroundWorkers from "../../extensions/orchestration/background.ts";
import releaseExtension from "../../extensions/orchestration/release.ts";

// Every temporary file of the test process (worker artifacts, panel logs) goes here and goes at exit.
const testTemp = fs.mkdtempSync(path.join(os.tmpdir(), "phi-orchestration-test-"));
process.env.TMPDIR = testTemp;
process.on("exit", () => fs.rmSync(testTemp, { recursive: true, force: true }));

export class FakeHcError extends Error {
  readonly kind: string;
  constructor(kind: string, message = kind) {
    super(message);
    this.kind = kind;
  }
}

type Handler = (params: Record<string, any>) => unknown;

export interface FakeHc {
  socket: string;
  dir: string;
  calls: Array<{ method: string; params: Record<string, any> }>;
  handlers: Record<string, Handler>;
  close(): Promise<void>;
}

/** An hc socket answering with `handlers`; unknown methods fail with kind `unknown_method`. */
export async function fakeHc(handlers: Record<string, Handler> = {}): Promise<FakeHc> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phi-fake-hc-"));
  const socket = path.join(dir, "hc.sock");
  const fake: FakeHc = { socket, dir, calls: [], handlers, close: async () => undefined };
  const server = net.createServer((connection) => {
    let buffer = "";
    connection.on("data", async (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const request = JSON.parse(buffer.slice(0, end));
      fake.calls.push({ method: request.method, params: request.params });
      let response: Record<string, unknown>;
      try {
        const handler = fake.handlers[request.method];
        if (!handler) throw new FakeHcError("unknown_method", `no fake for ${request.method}`);
        response = { jsonrpc: "2.0", id: request.id, result: await handler(request.params) ?? {} };
      } catch (error) {
        const kind = error instanceof FakeHcError ? error.kind : "error";
        response = { jsonrpc: "2.0", id: request.id, error: { code: -32000, message: (error as Error).message, data: { kind } } };
      }
      connection.end(`${JSON.stringify(response)}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  fake.close = () => new Promise<void>((resolve) => server.close(() => { fs.rmSync(dir, { recursive: true, force: true }); resolve(); }));
  return fake;
}

/** A terminal record as hc returns it. */
export function terminalRecord(address: string, labels: Record<string, string>, extra: Record<string, unknown> = {}): Record<string, any> {
  return { address, argv: [], cwd: "/", state: "live", labels, created_ms: Date.now(), ...extra };
}

type Listener = (...args: any[]) => any;

/** Pi's extension API, recording what extensions register and do. */
export function fakePi() {
  const handlers = new Map<string, Listener[]>();
  const bus = new Map<string, Set<Listener>>();
  const state = {
    tools: new Map<string, any>(),
    commands: new Map<string, any>(),
    shortcuts: new Map<string, any>(),
    entries: [] as Array<{ customType: string; data: unknown }>,
    sentUserMessages: [] as Array<{ text: string; options: unknown }>,
    active: ["read", "bash", "do"] as string[],
    all: ["read", "bash", "do", "wait"],
    model: undefined as unknown,
    thinking: "high",
  };
  const api: any = {
    on: (event: string, listener: Listener) => { handlers.set(event, [...handlers.get(event) ?? [], listener]); },
    registerTool: (tool: any) => { state.tools.set(tool.name, tool); },
    registerCommand: (name: string, command: any) => { state.commands.set(name, command); },
    registerShortcut: (key: string, shortcut: any) => { state.shortcuts.set(key, shortcut); },
    registerProvider: () => undefined,
    events: {
      on: (event: string, listener: Listener) => {
        bus.set(event, (bus.get(event) ?? new Set()).add(listener));
        return () => bus.get(event)?.delete(listener);
      },
      emit: (event: string, data: unknown) => { for (const listener of bus.get(event) ?? []) listener(data); },
    },
    getActiveTools: () => [...state.active],
    setActiveTools: (tools: string[]) => { state.active = [...tools]; },
    getAllTools: () => state.all.map((name) => ({ name })),
    appendEntry: (customType: string, data: unknown) => { state.entries.push({ customType, data }); },
    getThinkingLevel: () => state.thinking,
    setThinkingLevel: (level: string) => { state.thinking = level; },
    setModel: async (model: unknown) => { state.model = model; return true; },
    sendUserMessage: (text: string, options: unknown) => { state.sentUserMessages.push({ text, options }); },
    sendMessage: () => undefined,
    getSessionName: () => undefined,
  };
  async function emit(event: string, payload: unknown, ctx: unknown): Promise<unknown[]> {
    const results = [];
    for (const listener of handlers.get(event) ?? []) results.push(await listener(payload, ctx));
    return results;
  }
  return { api, state, emit, bus };
}

/** The release offers and background workers that do and wait share, registered on `api`. */
export const shared = (api: any) => [releaseExtension(api), backgroundWorkers(api)] as const;

export const MODEL = { provider: "fx", id: "one", reasoning: true, contextWindow: 100_000, maxTokens: 1000 };

/** An extension context over an in-memory or persisted session. */
export function fakeContext(options: { cwd: string; session?: SessionManager; notifications?: string[] }) {
  const notifications = options.notifications ?? [];
  const session = options.session ?? SessionManager.inMemory(options.cwd);
  const ctx: any = {
    cwd: options.cwd,
    hasUI: false,
    model: MODEL,
    modelRegistry: { find: (provider: string, id: string) => provider === "fx" ? { ...MODEL, id } : undefined, getAvailable: () => [MODEL] },
    sessionManager: session,
    signal: undefined,
    shutdownCalls: 0,
    shutdown() { ctx.shutdownCalls++; },
    isIdle: () => true,
    abort: async () => undefined,
    waitForIdle: async () => undefined,
    getContextUsage: () => ({ percent: 10 }),
    ui: {
      notify: (text: string) => { notifications.push(text); },
      setStatus: () => undefined,
      setWidget: () => undefined,
      theme: { fg: (_color: string, text: string) => text },
    },
  };
  return ctx;
}

/** Run with these environment variables, restoring the previous values afterwards. */
export async function withEnv<T>(values: Record<string, string | undefined>, action: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return await action(); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export const tempDir = (prefix = "phi-test-"): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
