import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { SnapshotStore } from "../../extensions/browser/snapshots.ts";
import { sessionSnapshotDirectory } from "../../extensions/browser/snapshot-copy.ts";
import workerTools, { WORKER_ENTRY } from "../../extensions/orchestration/workers.ts";
import waitTool from "../../extensions/orchestration/wait.ts";
import { CACHE_RELEASE_MS, RELEASE_SHORTCUT } from "../../extensions/orchestration/release.ts";
import { artifact, parseRequest, type WorkerResult } from "../../extensions/orchestration/protocol.ts";
import { runWorker } from "../../extensions/orchestration/runner.ts";
import { localMachine } from "../../extensions/orchestration/machine.ts";
import { forkHere } from "../../extensions/orchestration/fork.ts";
import { hcClient } from "../../lib/hc.ts";
import { fakeContext, fakeHc, FakeHcError, fakePi, tempDir, terminalRecord, withEnv, type FakeHc, shared } from "./fakes.ts";
import { installSshStub, setSessionRemote } from "./ssh-stub.ts";

/** hc fakes where each started terminal is a worker that answers through `behave`. */
function workerHc(behave: (env: Record<string, string>, argv: string[]) => Partial<WorkerResult> | "exit" | "hang") {
  const terminals = new Map<string, any>();
  let next = 1;
  return {
    terminals,
    handlers: {
      "terminal.run": (params: any) => {
        const address = `t${++next}`;
        const record = terminalRecord(address, params.labels, { argv: params.argv, cwd: params.cwd });
        terminals.set(address, record);
        const dir = params.env.PHI_WORKER;
        const request = parseRequest(fs.readFileSync(artifact(dir, "request.json"), "utf8"));
        setTimeout(() => {
          const outcome = behave(params.env, params.argv);
          if (outcome === "hang") return;
          if (outcome !== "exit") fs.writeFileSync(artifact(dir, "result.json"), JSON.stringify({ id: request.id, timestamp: "now", result: "ok", ...outcome }));
          record.state = "finished";
          record.exit_code = 0;
        }, 50);
        return record;
      },
      "terminal.get": ({ terminal }: any) => terminals.get(terminal),
      "terminal.kill": ({ terminal }: any) => { terminals.get(terminal).state = "finished"; return terminals.get(terminal); },
      "terminal.list": () => ({ terminals: [...terminals.values()], machines: [], hidden_finished: 0 }),
    },
  };
}

function parentSession(dir: string) {
  const session = SessionManager.create(dir, `${dir}/sessions`);
  session.appendMessage({ role: "user", content: "please", timestamp: 1 });
  session.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "do", arguments: { task: "Investigate x" } }], stopReason: "toolUse", api: "x", provider: "fx", model: "one", usage: {} as any, timestamp: 2 } as any);
  return session;
}

async function withHc<T>(hc: FakeHc, action: () => Promise<T>): Promise<T> {
  return withEnv({ HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: hc.socket, PI_NESTED: undefined, PHI_PI: "pi" }, action);
}

test("do forks the conversation before its call, runs a worker in hc and returns its result", async (t) => {
  const dir = tempDir();
  const fake = workerHc(() => ({ result: "x is fine", retrospective: "everything was ok" }));
  const hc = await fakeHc(fake.handlers);
  t.after(() => hc.close());
  const pi = fakePi();
  workerTools(pi.api, ...shared(pi.api));
  const session = parentSession(dir);
  const ctx = fakeContext({ cwd: dir, session });
  const updates: string[] = [];
  const result = await withHc(hc, async () => {
    await pi.emit("tool_call", { toolName: "do", toolCallId: "call-1" }, ctx);
    return pi.state.tools.get("do").execute("call-1", { task: "Investigate x" }, undefined, (update: any) => updates.push(update.content.map((c: any) => c.text).join("\n")), ctx);
  });
  assert.equal(result.structuredContent.state, "finished");
  assert.equal(result.structuredContent.result, "x is fine");
  assert.match(result.content[0].text, /Worker do-\w+\. Worker model: fx\/one; thinking: high\.\n\nx is fine\n\n---\n\nRetrospective:\neverything was ok/);
  assert.ok(updates.some((text) => /Starting worker do-/.test(text)));

  const run = hc.calls.find((call) => call.method === "terminal.run")!.params;
  assert.equal(run.parent, "t1");
  assert.equal(run.no_notify, true);
  assert.equal(run.rm, true);
  assert.equal(run.outlive_parent, false);
  assert.equal(run.labels.phi, "worker");
  assert.equal(run.labels["phi.title"], "🔍 x");
  assert.equal(run.env.PI_NESTED, "1");
  const sessionFile = run.argv[run.argv.indexOf("--session") + 1];
  assert.deepEqual(run.argv.slice(0, 1), ["pi"]);
  assert.deepEqual(run.argv.slice(3, 9), ["--provider", "fx", "--model", "one", "--thinking", "high"]);
  const request = parseRequest(fs.readFileSync(artifact(run.env.PHI_WORKER, "request.json"), "utf8"));
  assert.equal(run.argv.at(-1), request.prompt, "the first prompt is Pi's initial message");
  assert.match(request.prompt, /^Complete the worker task[\s\S]*Task:\n\nInvestigate x$/);
  assert.deepEqual(request.tools, ["read", "bash", "do"]);

  const child = SessionManager.open(sessionFile);
  const messages = child.getBranch().filter((entry) => entry.type === "message");
  assert.deepEqual(messages.map((entry: any) => entry.message.role), ["user"], "the calling assistant message is not inherited");
  assert.equal(child.getHeader()?.parentSession, session.getSessionFile());
  assert.equal(pi.state.entries.find((entry) => entry.customType === WORKER_ENTRY)?.data && (pi.state.entries[0].data as any).sessionFile, sessionFile);

  // Resume reuses the stored session and model with a new request.
  session.appendCustomEntry(WORKER_ENTRY, pi.state.entries[0].data);
  const name = (pi.state.entries[0].data as any).name;
  const resumed: any = await withHc(hc, () => pi.state.tools.get("do").execute("call-2", { task: "Also y", resume: name }, undefined, undefined, ctx));
  assert.equal(resumed.structuredContent.worker, name);
  const second = hc.calls.filter((call) => call.method === "terminal.run")[1].params;
  assert.equal(second.argv[second.argv.indexOf("--session") + 1], sessionFile);
  assert.equal(second.labels["phi.title"], "🔍 x", "a resumed worker keeps its title");
  assert.match(second.argv.at(-1), /Continue your existing work/);
});

test("background releases the running workers; a finished one keeps its result; wait returns it, also again; leaving the session ends the rest", async (t) => {
  const dir = tempDir();
  const fake = workerHc((_env, argv) => argv.at(-1)!.includes("quick") ? { result: "quick done" } : "hang");
  const hc = await fakeHc(fake.handlers);
  t.after(() => hc.close());
  const pi = fakePi();
  const [releases, background] = shared(pi.api);
  workerTools(pi.api, releases, background);
  waitTool(pi.api, releases, background);
  const notifications: string[] = [];
  const ctx = fakeContext({ cwd: dir, session: parentSession(dir), notifications });
  const start = (id: string, task: string) => withHc(hc, async () => {
    let started!: () => void;
    const starting = new Promise<void>((resolve) => { started = resolve; });
    await pi.emit("tool_call", { toolName: "do", toolCallId: id }, ctx);
    const call = pi.state.tools.get("do").execute(id, { task, fresh: true }, undefined, () => started(), ctx) as Promise<any>;
    await starting;
    return { call };
  });
  const release = () => pi.state.shortcuts.get(RELEASE_SHORTCUT).handler(ctx);
  const wait = (id: string, name: string, timeout: number): Promise<any> =>
    pi.state.tools.get("wait").execute(id, { worker: name, timeout }, undefined, undefined, ctx);

  const [quick, slow] = await Promise.all([start("call-1", "Do the quick check"), start("call-2", "Investigate x")]);
  assert.equal((await quick.call).structuredContent.state, "finished");
  await release();
  const moved = await slow.call;
  const name = moved.structuredContent.worker;
  assert.equal(moved.structuredContent.state, "background");
  assert.match(moved.content[0].text, /\nThe user moved this worker to the background\. It was not cancelled and keeps running\./);
  const early = await wait("w1", name, 1);
  assert.equal(early.structuredContent.state, "timeout");
  assert.match(early.content[0].text, /The worker still runs in the background\.$/);
  assert.ok(!hc.calls.some((call) => call.method === "terminal.kill"), "backgrounding stops nothing");

  const run = hc.calls.filter((call) => call.method === "terminal.run")[1]!.params;
  const request = parseRequest(fs.readFileSync(artifact(run.env.PHI_WORKER, "request.json"), "utf8"));
  fs.writeFileSync(artifact(run.env.PHI_WORKER, "result.json"), JSON.stringify({ id: request.id, timestamp: "now", result: "x is fine" }));
  for (const id of ["w2", "w3"]) {
    const done = await wait(id, name, 10);
    assert.equal(done.structuredContent.state, "finished");
    assert.equal(done.structuredContent.name, name);
    assert.match(done.content[0].text, /^Worker do-\w+\. [^\n]*\n\nx is fine\n\nThe worker returned its result after \d+s\.$/);
  }
  assert.ok(notifications.some((text) => text.startsWith(`Background worker ${name} finished.`)));
  await assert.rejects(wait("w4", "do-unknown", 1), /No background worker do-unknown: it was never moved to the background/);

  const third = await start("call-3", "Investigate y");
  await release();
  await third.call;
  await pi.emit("session_shutdown", { reason: "reload" }, ctx);
  assert.ok(hc.calls.some((call) => call.method === "terminal.kill"), "leaving the session ends a background worker");
});

test("a running worker moves to the background 45 minutes after the last model response, before the prompt cache expires", async (t) => {
  const dir = tempDir();
  const fake = workerHc(() => "hang");
  let started!: () => void;
  const starting = new Promise<void>((resolve) => { started = resolve; });
  const hc = await fakeHc({ ...fake.handlers, "terminal.run": (params: any) => { const record = fake.handlers["terminal.run"](params); started(); return record; } });
  t.after(() => hc.close());
  const pi = fakePi();
  workerTools(pi.api, ...shared(pi.api));
  const ctx = fakeContext({ cwd: dir, session: parentSession(dir) });
  t.mock.timers.enable({ apis: ["Date"] });
  await pi.emit("message_end", { message: { role: "assistant" } }, ctx);
  t.mock.timers.setTime(Date.now() + CACHE_RELEASE_MS);
  const moved: any = await withHc(hc, () => pi.state.tools.get("do").execute("call-1", { task: "Investigate x", fresh: true }, undefined, undefined, ctx));
  assert.equal(moved.structuredContent.state, "background");
  assert.match(moved.content[0].text, /\nMoved to the background before the prompt cache expires\. It was not cancelled and keeps running\./);
  await starting;
  await pi.emit("session_shutdown", { reason: "reload" }, ctx);
});

test("workers and forks here inherit this session's SSH target with remote folders; workers on hc machines do not", { timeout: 20_000 }, async (t) => {
  const stub = installSshStub(t);
  const project = `${stub.home}/proj`;
  fs.mkdirSync(`${project}/sub`, { recursive: true });
  setSessionRemote(t, `box:${project}`);
  const dir = tempDir();
  const fake = workerHc(() => ({ result: "ok" }));
  const hc = await fakeHc({
    ...fake.handlers,
    "machine.list": () => ({ machines: [{ name: "vps", state: "connected" }] }),
    // The hc machine is this one: its sh scripts run here.
    "machine.exec": ({ argv, input }: any) => {
      const result = spawnSync(argv[0], argv.slice(1), { input: input === undefined ? undefined : Buffer.from(input, "base64") });
      return { code: result.status, stdout: result.stdout.toString("base64"), stderr: result.stderr.toString("base64"), timed_out: false };
    },
  });
  t.after(() => hc.close());
  const pi = fakePi();
  workerTools(pi.api, ...shared(pi.api));
  const ctx = fakeContext({ cwd: dir, session: parentSession(dir) });
  const call = (tool: string, id: string, params: Record<string, unknown>): Promise<any> => withHc(hc, async () => {
    await pi.emit("tool_call", { toolName: tool, toolCallId: id }, ctx);
    return pi.state.tools.get(tool).execute(id, params, undefined, undefined, ctx);
  });
  const runs = () => hc.calls.filter((entry) => entry.method === "terminal.run").map((entry) => entry.params);

  const done = await call("do", "call-1", { task: "Investigate x" });
  assert.equal(runs()[0].env.PI_REMOTE, `box:${project}/`);
  assert.equal(runs()[0].cwd, dir, "the worker's Pi stays in this session's local directory");
  assert.equal(done.structuredContent.remote, `box:${project}/`);
  assert.match(done.content[0].text, new RegExp(`Tools run on box:${project}/ over SSH`));
  assert.equal(done.details.sessionCommand, `hc run --bg -- env 'PI_REMOTE=box:${project}/' pi --session '${done.details.sessionFile}'`);

  await call("do", "call-2", { task: "Standalone", fresh: true, folder: "sub" });
  assert.equal(runs()[1].env.PI_REMOTE, `box:${project}/sub/`, "a folder is a path on the SSH host");

  const elsewhere = await call("do", "call-3", { task: "There", fresh: true, on: "vps" });
  assert.equal(runs()[2].on, "vps");
  assert.equal(runs()[2].env.PI_REMOTE, undefined);
  assert.equal(elsewhere.structuredContent.remote, undefined);

  // A fork is this terminal's sibling: its hc parent, and its Herdr space as a new tab there.
  fake.terminals.set("t1", terminalRecord("t1", { "herdr.space": "sp1", "herdr.tab": "tb1" }, { parent: "t0" }));
  const fork = await withHc(hc, async () => {
    Object.assign(hc.handlers, { "terminal.run": (params: any) => terminalRecord("t9", params.labels) });
    return forkHere(pi.api, ctx, { folder: "sub" }, null);
  });
  assert.equal(fork.terminal, "t9");
  assert.deepEqual([runs()[3].labels.phi, runs()[3].cwd, runs()[3].env.PI_REMOTE], ["fork", dir, `box:${project}/sub/`]);
  assert.deepEqual([runs()[3].parent, runs()[3].no_parent, runs()[3].outlive_parent], ["t0", undefined, true]);
  assert.deepEqual([runs()[3].labels["phi.parent"], runs()[3].labels["herdr.space"], runs()[3].labels["herdr.tab"]], ["t1", "sp1", undefined]);

  // A top-level terminal's sibling has no parent.
  fake.terminals.set("t1", terminalRecord("t1", {}, { parent: null }));
  await withHc(hc, () => forkHere(pi.api, ctx, {}, null));
  assert.deepEqual([runs()[4].parent, runs()[4].no_parent, runs()[4].labels["herdr.space"]], [undefined, true, undefined]);
});

test("fork-here copies saved browser evidence before starting its independent session", async (t) => {
  const dir = tempDir();
  const session = parentSession(dir);
  const snapshots = new SnapshotStore({ directory: sessionSnapshotDirectory(dir, session.getSessionId()) });
  const saved = await snapshots.save({ kind: "browser", metadata: {}, md: "Parent evidence" });
  const hc = await fakeHc({
    "terminal.list": () => ({ terminals: [], machines: [], hidden_finished: 0 }),
    "terminal.get": () => terminalRecord("t1", {}),
    "terminal.run": async (params) => {
      const child = SessionManager.open(params.argv[params.argv.indexOf("--session") + 1]);
      assert.notEqual(child.getSessionId(), session.getSessionId());
      const copied = new SnapshotStore({ directory: sessionSnapshotDirectory(dir, child.getSessionId()) });
      assert.equal((await copied.read(saved.id)).text, "Parent evidence");
      return terminalRecord("t2", params.labels);
    },
  });
  t.after(() => hc.close());
  const result = await withEnv({ PI_CODING_AGENT_DIR: dir }, () =>
    withHc(hc, () => forkHere(fakePi().api, fakeContext({ cwd: dir, session }), {}, null)));
  assert.equal(result.terminal, "t2");
});

test("a worker that exits without a result fails with its last reply; cancellation ends its terminal", async (t) => {
  const dir = tempDir();
  const sessionFile = `${dir}/s.jsonl`;
  fs.writeFileSync(sessionFile, "");
  const exiting = workerHc(() => {
    fs.appendFileSync(sessionFile, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "partial work" }] } })}\n`);
    return "exit";
  });
  const hc = await fakeHc(exiting.handlers);
  t.after(() => hc.close());
  const run = async (signal?: AbortSignal) => {
    const artifactDir = tempDir("phi-worker-");
    fs.writeFileSync(artifact(artifactDir, "request.json"), JSON.stringify({ id: "r", prompt: "p", tools: [], model: { provider: "fx", id: "one" }, thinkingLevel: "off" }));
    return runWorker({ hc: hcClient(hc.socket), parent: "t1", machine: localMachine, id: "r", name: "do-x", title: "x", cwd: dir, sessionFile, args: [], env: {}, artifactDir, prompt: "p" }, { signal });
  };
  await assert.rejects(run(), /exited with code 0 before writing a result\.\nIts last reply:\npartial work/);

  const hanging = workerHc(() => "hang");
  Object.assign(hc.handlers, hanging.handlers);
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("stop")), 300);
  await assert.rejects(run(controller.signal), /aborted/);
  assert.ok(hc.calls.some((call) => call.method === "terminal.kill"), "the worker's terminal was ended");
});

test("a worker survives terminal reads a busy hc fails, and fails once hc stays unreadable", async (t) => {
  const dir = tempDir();
  const sessionFile = `${dir}/s.jsonl`;
  fs.writeFileSync(sessionFile, "");
  const busy = () => { throw new FakeHcError("unavailable", "registry persistence timed out; the operation may already have completed"); };
  const finishing = workerHc(() => ({ result: "done anyway" }));
  const hc = await fakeHc({ ...finishing.handlers, "terminal.get": busy });
  t.after(() => hc.close());
  const run = (hcOutageMs?: number) => {
    const artifactDir = tempDir("phi-worker-");
    fs.writeFileSync(artifact(artifactDir, "request.json"), JSON.stringify({ id: "r", prompt: "p", tools: [], model: { provider: "fx", id: "one" }, thinkingLevel: "off" }));
    return runWorker({ hc: hcClient(hc.socket), parent: "t1", machine: localMachine, id: "r", name: "do-x", title: "x", cwd: dir, sessionFile, args: [], env: {}, artifactDir, prompt: "p" }, { hcOutageMs });
  };
  assert.equal((await run()).result, "done anyway");
  assert.ok(hc.calls.some((call) => call.method === "terminal.get"), "the worker's state was read and failed");

  Object.assign(hc.handlers, workerHc(() => "hang").handlers, { "terminal.get": busy });
  await assert.rejects(run(1), /hc could not report worker do-x's terminal t\d+ for \d+ s: registry persistence timed out/);
});

test("worker tools refuse undeclared arguments, folder without fresh, and resume with rank or fresh", async () => {
  const pi = fakePi();
  workerTools(pi.api, ...shared(pi.api));
  const tool = pi.state.tools.get("do");
  assert.throws(() => tool.prepareArguments({ task: "x", rank: 1 }), /Configure \/delegate-models/);
  assert.throws(() => tool.prepareArguments({ task: "x", folder: "y" }), /folder needs fresh/);
  assert.equal(tool.prepareArguments({ task: "x", fresh: true, folder: "y" }).folder, "y");
  assert.throws(() => tool.prepareArguments({ task: "x", resume: "do-a", fresh: true }), /cannot be combined/);
  assert.deepEqual([...pi.state.tools.keys()], ["do"], "do with fresh replaces delegate and microdo");
  assert.equal(pi.state.tools.get("do").exposure, undefined, "codemode scripts may call worker tools by default");
});
