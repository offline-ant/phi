import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import * as fs from "node:fs";
import { test } from "node:test";
import panelTools from "../../extensions/orchestration/panels.ts";
import waitTool from "../../extensions/orchestration/wait.ts";
import { PROMPT_INTEGRATION } from "../../extensions/orchestration/panel-output.ts";
import { fakeContext, fakeHc, fakePi, FakeHcError, tempDir, terminalRecord, withEnv, shared } from "./fakes.ts";
import { installSshStub, setSessionRemote } from "./ssh-stub.ts";
import { isolateHeavyLock } from "../heavy.ts";

/** hc fakes that run each terminal's argv as a local process, typing into its stdin. */
function processHc() {
  const terminals = new Map<string, { record: any; child: ChildProcess }>();
  let next = 1;
  const get = (address: string) => {
    const terminal = terminals.get(address);
    if (!terminal) throw new FakeHcError("not_found");
    return terminal;
  };
  return {
    terminals,
    handlers: {
      "terminal.run": (params: any) => {
        const address = `t${++next}`;
        const child = spawn(params.argv[0], params.argv.slice(1), { cwd: params.cwd, env: { ...process.env, ...params.env, SHELL: "/bin/bash" }, stdio: ["pipe", "ignore", "ignore"] });
        const record = terminalRecord(address, { ...params.labels }, { argv: params.argv, cwd: params.cwd });
        child.on("exit", (code) => { record.state = "finished"; record.exit_code = code; });
        terminals.set(address, { record, child });
        return record;
      },
      "terminal.get": ({ terminal }: any) => get(terminal).record,
      "terminal.list": ({ labels }: any) => ({
        terminals: [...terminals.values()].map(({ record }) => record).filter((record) => Object.entries(labels).every(([key, value]) => record.labels[key] === value)),
        machines: [], hidden_finished: 0,
      }),
      "terminal.label": ({ terminal, labels }: any) => { Object.assign(get(terminal).record.labels, labels); return get(terminal).record; },
      "terminal.send": ({ terminal, text }: any) => { get(terminal).child.stdin!.write(`${text}\r`); return { turn: 0 }; },
      "terminal.keys": ({ terminal, keys }: any) => { get(terminal).child.stdin!.write(keys.map((key: string) => key === "ctrl+c" ? "\x03" : key).join("")); return { turn: 0 }; },
      "terminal.read": ({ terminal }: any) => ({ text: fs.readFileSync(get(terminal).record.labels["phi.log"], "utf8").replace(/\x1b[^\x07]*\x07/g, ""), complete: true, how: "history" }),
      "terminal.kill": ({ terminal }: any) => { get(terminal).child.kill("SIGKILL"); return get(terminal).record; },
      "terminal.rm": ({ terminal }: any) => { terminals.delete(terminal); return { removed: terminal }; },
    },
  };
}

test("panels run a marked shell: send returns a command's output and status, wait follows, close cleans up", { timeout: 20_000 }, async (t) => {
  const fake = processHc();
  const hc = await fakeHc(fake.handlers);
  const dir = tempDir();
  t.after(async () => {
    for (const { child } of fake.terminals.values()) child.kill("SIGKILL");
    await hc.close();
  });
  const pi = fakePi();
  panelTools(pi.api, 1500);
  waitTool(pi.api, ...shared(pi.api));
  const ctx = fakeContext({ cwd: dir });
  const tool = (name: string, params: unknown) => pi.state.tools.get(name).execute("id", params, undefined, undefined, ctx);
  await withEnv({ HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: hc.socket }, async () => {
    const started = await tool("panel_start", { name: "sh", command: `exec bash --noprofile --rcfile ${PROMPT_INTEGRATION.bash} -i` });
    assert.equal(started.structuredContent.terminal, "t2");
    const run = hc.calls.find((call) => call.method === "terminal.run")!.params;
    assert.deepEqual([run.parent, run.outlive_parent, run.rm, run.labels.phi, run.labels["phi.name"]], ["t1", false, false, "panel", "sh"]);
    await assert.rejects(tool("panel_start", { name: "sh", command: "true" }), /already exists/);

    const idle = await tool("wait", { panel: "sh", timeout: 10 });
    assert.ok(["idle", "prompt"].includes(idle.structuredContent.state), idle.content[0].text);

    const sent = await tool("panel_send", { name: "sh", text: "echo one; echo two; false" });
    assert.equal(sent.structuredContent.state, "finished", sent.content[0].text);
    assert.equal(sent.structuredContent.output, "one\ntwo");
    assert.equal(sent.structuredContent.exit_code, 1);
    await assert.rejects(tool("wait", { panel: "sh", match: "^two$", timeout: 5 }),
      /^Error: panel sh is idle at its prompt with no new output; an earlier panel_send or wait result returned it\.$/);

    const running = await tool("panel_send", { name: "sh", text: "sleep 2.5; echo late" });
    assert.equal(running.structuredContent.state, "running", "longer than the follow window");
    const waited = await tool("wait", { panel: "sh", match: "^late$", timeout: 10 });
    assert.equal(waited.structuredContent.state, "matched");

    const read = await tool("panel_read", { name: "sh", lines: 50 });
    assert.match(read.structuredContent.output, /late/);

    const log = fake.terminals.get("t2")!.record.labels["phi.log"];
    await tool("panel_close", { name: "sh" });
    assert.equal(fs.existsSync(log), false, "the capture log is removed");
    await assert.rejects(tool("panel_read", { name: "sh" }), /No panel named 'sh'/);
  });
});

test("unmarked input warns once per panel and program; an agent panel needs no marks and wait follows its turn", { timeout: 20_000 }, async (t) => {
  const fake = processHc();
  const hc = await fakeHc(fake.handlers);
  const dir = tempDir();
  t.after(async () => {
    for (const { child } of fake.terminals.values()) child.kill("SIGKILL");
    await hc.close();
  });
  const pi = fakePi();
  panelTools(pi.api, 1500);
  waitTool(pi.api, ...shared(pi.api));
  const notifications: string[] = [];
  const ctx = { ...fakeContext({ cwd: dir, notifications }), hasUI: true };
  const tool = (name: string, params: unknown) => pi.state.tools.get(name).execute("id", params, undefined, undefined, ctx);
  await withEnv({ HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: hc.socket }, async () => {
    await tool("panel_start", { name: "agent", command: "exec cat" });
    const first = await tool("panel_send", { name: "agent", text: "one" });
    assert.match(first.structuredContent.warning, /no OSC 133 prompt marks/);
    const second = await tool("panel_send", { name: "agent", text: "two" });
    assert.equal(second.structuredContent.warning, undefined, "the warning is given once");
    assert.equal(notifications.length, 1);

    // hc reports status and finished turns for agents such as Pi.
    const record = fake.terminals.get("t2")!.record;
    Object.assign(record, { status: { app: "pi", state: "idle" }, turn: 3 });
    assert.equal((await tool("wait", { panel: "agent", timeout: 5 })).structuredContent.state, "turn", "an idle agent answers at once");

    const sent = await tool("panel_send", { name: "agent", text: "review it" });
    assert.equal(sent.structuredContent.warning, undefined, sent.content[0].text);
    assert.equal(notifications.length, 1);
    assert.equal(record.labels["phi.turn"], "3");

    record.status = { app: "pi", state: "working" };
    setTimeout(() => Object.assign(record, { status: { app: "pi", state: "done" }, turn: 4 }), 300);
    const waited = await tool("wait", { panel: "agent", timeout: 15 });
    assert.equal(waited.structuredContent.state, "turn", waited.content[0].text);
    assert.match(waited.content[0].text, /turn ended \(done\)/);
  });
});

test("a remote session's panel runs its command on the SSH host, in a remote folder; the capture stays local", { timeout: 20_000 }, async (t) => {
  const stub = installSshStub(t);
  const project = `${stub.home}/proj`;
  fs.mkdirSync(`${project}/sub`, { recursive: true });
  setSessionRemote(t, `box:${project}`);
  const fake = processHc();
  const hc = await fakeHc(fake.handlers);
  t.after(() => hc.close());
  const pi = fakePi();
  panelTools(pi.api);
  waitTool(pi.api, ...shared(pi.api));
  const local = tempDir();
  const ctx = fakeContext({ cwd: local });
  const tool = (name: string, params: unknown) => pi.state.tools.get(name).execute("id", params, undefined, undefined, ctx);
  await withEnv({ HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: hc.socket }, async () => {
    const started = await tool("panel_start", { name: "rem", command: "pwd", folder: "sub" });
    assert.deepEqual([started.structuredContent.cwd, started.structuredContent.remote], [`${project}/sub`, `box:${project}/sub/`]);
    const run = hc.calls.find((call) => call.method === "terminal.run")!.params;
    assert.equal(run.cwd, local, "the local terminal starts in this session's directory");
    assert.equal((await tool("wait", { panel: "rem", timeout: 10 })).structuredContent.state, "exited");
    const read = await tool("panel_read", { name: "rem" });
    assert.match(read.structuredContent.output, new RegExp(`${project}/sub`));
    assert.ok(stub.scripts().some(({ destination, script }) => destination === "box" && script.includes("exec bash -l -c 'pwd'")));
    await tool("panel_close", { name: "rem" });

    isolateHeavyLock(t);
    await tool("panel_start", { name: "remheavy", command: "echo built", heavy: true });
    assert.equal((await tool("wait", { panel: "remheavy", timeout: 10 })).structuredContent.state, "exited");
    assert.match((await tool("panel_read", { name: "remheavy" })).structuredContent.output, /phi-heavy: running\s+built/);
    assert.ok(stub.scripts().some(({ script }) => script.includes("flock --close /tmp/phi-heavy.lock")), "the lock is taken on the SSH host");
    assert.equal(JSON.parse(hc.calls.findLast((call) => call.method === "terminal.run")!.params.labels["phi.heavy"]).host, "box");
    await tool("panel_close", { name: "remheavy" });
  });
});

test("a heavy panel queues for the host's lock, holds it for its command's lifetime and reports both phases", { timeout: 20_000 }, async (t) => {
  const { flock, lock } = isolateHeavyLock(t);
  const fake = processHc();
  const hc = await fakeHc(fake.handlers);
  const holder = spawn(flock, ["--close", lock, "sleep", "15"], { stdio: "ignore", detached: true });
  const release = () => { try { process.kill(-holder.pid!, "SIGKILL"); } catch { /* gone */ } };
  t.after(async () => {
    release();
    for (const { child } of fake.terminals.values()) child.kill("SIGKILL");
    await hc.close();
  });
  const pi = fakePi();
  panelTools(pi.api);
  waitTool(pi.api, ...shared(pi.api));
  const ctx = fakeContext({ cwd: tempDir() });
  const tool = (name: string, params: unknown) => pi.state.tools.get(name).execute("id", params, undefined, undefined, ctx);
  const free = () => spawnSync(flock, ["-n", lock, "true"]).status === 0;
  for (let i = 0; i < 100 && free(); i++) await delay(20);
  await withEnv({ HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: hc.socket }, async () => {
    await tool("panel_start", { name: "build", command: "echo compiling; exec sleep 15", heavy: true });
    const record = fake.terminals.get("t2")!.record;
    const queued = JSON.parse(record.labels["phi.heavy"]);
    assert.deepEqual([queued.jobs[0].command, queued.jobs[0].running, queued.pid], ["echo", false, undefined]);
    assert.equal((await tool("wait", { panel: "build", match: "waiting for the heavy lock", timeout: 10 })).structuredContent.state, "matched");
    release();
    assert.equal((await tool("wait", { panel: "build", match: "^compiling", timeout: 10 })).structuredContent.state, "matched");
    for (let i = 0; i < 50 && !JSON.parse(record.labels["phi.heavy"]).jobs[0].running; i++) await delay(100);
    assert.equal(JSON.parse(record.labels["phi.heavy"]).jobs[0].running, true, "the panel's Pi saw the lock taken");
    assert.equal(free(), false, "the panel's command holds the lock");
    await tool("panel_close", { name: "build" });
    for (let i = 0; i < 50 && !free(); i++) await delay(100);
    assert.equal(free(), true, "closing the panel releases the lock");
  });
});

test("an exited panel refuses input and reports its exit code", { timeout: 20_000 }, async (t) => {
  const fake = processHc();
  const hc = await fakeHc(fake.handlers);
  t.after(() => hc.close());
  const pi = fakePi();
  panelTools(pi.api);
  waitTool(pi.api, ...shared(pi.api));
  const ctx = fakeContext({ cwd: tempDir() });
  const tool = (name: string, params: unknown) => pi.state.tools.get(name).execute("id", params, undefined, undefined, ctx);
  await withEnv({ HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: hc.socket }, async () => {
    await tool("panel_start", { name: "job", command: "echo working; exit 3" });
    const waited = await tool("wait", { panel: "job", timeout: 10 });
    assert.equal(waited.structuredContent.state, "exited");
    assert.equal(waited.structuredContent.exit_code, 3);
    await assert.rejects(tool("panel_send", { name: "job", text: "x" }), /exited with status 3/);
    await tool("panel_close", { name: "job" });
  });
});
