// Native bash -> hc labels -> the Agents sidebar, with no live terminal or desktop.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { bashToolDefinition } from "../../lib/bash-tool.ts";
import { createRemoteToolDefinitions } from "../../extensions/orchestration/remote-tools.ts";
import { RemoteSession } from "../../extensions/orchestration/remote-session.ts";
import { isolateHeavyLock } from "../heavy.ts";
import { fakeHc, fakeContext, withEnv } from "./fakes.ts";
import { installSshStub } from "./ssh-stub.ts";

// Exercise the mod's render paths. Record children and tooltips, not GPUI layout.
function sidebar(label: string, now: number, rail = false, override: Record<string, unknown> = {}) {
  const agent = { address: "t1", state: "live", status: "working", pid: process.pid, title: "build" };
  const worker = { ...agent, address: "t2", parent: "t1", labels: { "phi.heavy": label }, ...override };
  const all = [agent, worker, { ...worker, address: "t3", state: "finished" },
    { ...worker, address: "t4", foreground: { pid: process.pid + 1 } },
    { ...worker, address: "t5", labels: { "phi.heavy": "{" } }];
  const output: string[] = [];
  function element(icon?: string) {
    if (icon) output.push(icon);
    const el: object = new Proxy({}, {
      get: (_, method) => (...args: unknown[]) => {
        if (method === "when" && args[0]) (args[1] as (e: object) => void)(el);
        if ((method === "child" || method === "tooltip") && typeof args[0] === "string") output.push(args[0]);
        return el;
      },
    });
    return el;
  }
  const source = readFileSync(new URL("../../herdr-app/mods/phi-agents/main.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace("export default class", "class");
  runInNewContext(`${source}\nconst view = new Agents(); view.init({}, cx); view.render(cx);`, {
    View: class {}, div: element, svg: element, h_flex: element, v_flex: element,
    agents: () => rail ? [agent, worker] : [agent], terminals: () => all, panes: () => [], spaces: () => [],
    props: () => ({}), shared: (key: string) => key === "agents.sort" ? "grouped" : null, focused: () => null, setAgentOrder() {}, theme: () => ({}),
    layout: () => ({ id: "sidebar", size: { px: rail ? 44 : 268 } }),
    Date: { now: () => now }, localStorage: { getItem() {}, removeItem() {}, setItem() {} },
    cx: { timer: { every() {} } },
  });
  return output.join("\n");
}

test("heavy calls from one agent share a badge and clear independently; light calls do not publish", async (t) => {
  isolateHeavyLock(t);
  const events = new EventEmitter();
  const snapshots: string[] = [];
  const hc = await fakeHc({
    "terminal.label": ({ labels }) => {
      const value = labels["phi.heavy"];
      snapshots.push(value);
      events.emit(value ? "update" : "clear");
    },
  });
  t.after(() => hc.close());
  await withEnv({ HC_TERMINAL_SOCKET: hc.socket, HC_TERMINAL_ID: "t2" }, async () => {
    const tool = bashToolDefinition(hc.dir);
    const ctx = fakeContext({ cwd: hc.dir });
    await tool.execute("light", { command: "true" }, undefined, undefined, ctx);
    const stop = new AbortController();
    const first = tool.execute("a", { command: "cd . && sleep 15", heavy: true }, stop.signal, undefined, ctx);
    const aborted = assert.rejects(first, /Command aborted/);
    try {
      while (snapshots.length < 2) await once(events, "update");
      const second = tool.execute("b", { command: "printf private-argument", heavy: true }, undefined, undefined, ctx);
      while (snapshots.length < 3) await once(events, "update");
      const label = snapshots[2];
      const now = JSON.parse(label).jobs[0].since + 125_000;
      const view = sidebar(label, now);
      assert.match(view, /1 heavy · 1 queued/);
      assert.match(view, /phi-agents\/play.svg/);
      assert.ok(view.includes(`Running 2m 5s · sleep · ${hostname()}`));
      assert.ok(view.includes(` · printf · ${hostname()}`));
      assert.doesNotMatch(view, /private-argument/);
      const queued = sidebar(snapshots[0], now);
      assert.match(queued, /0 heavy · 1 queued/);
      assert.match(queued, /workspace-chrome\/clock\.svg/);
      assert.match(queued, /Queued \d+m \d+s · sleep/);
      assert.match(sidebar(label, now, true), /phi-agents\/play.svg/);
      // A panel's label has no pid and its terminal reports no agent status.
      const panelLabel = JSON.stringify({ host: "box", jobs: [{ command: "cargo build", running: false, since: now - 5000 }] });
      const panelView = sidebar(panelLabel, now, false, { status: null, labels: { phi: "panel", "phi.heavy": panelLabel } });
      assert.match(panelView, /Queued 0m 5s · cargo build · box/);
      assert.match(panelView, /0 heavy · \d queued/);
      const clear = once(events, "clear");
      stop.abort();
      await aborted;
      assert.equal((await second).isError, undefined);
      await clear;
      assert.equal(snapshots.at(-1), "");
      assert.doesNotMatch(sidebar("", now), /heavy ·|play\.svg|clock\.svg/);
      assert.ok(hc.calls.every(c => c.method === "terminal.label" && c.params.terminal === "t2"));
      assert.ok(snapshots.every(s => !s.includes("private-argument")));
    } finally {
      stop.abort();
    }
  });
});

test("SSH reports its execution host; a refused label does not affect the command", async (t) => {
  const stub = installSshStub(t);
  isolateHeavyLock(t);
  const events = new EventEmitter();
  const hc = await fakeHc({ "terminal.label": ({ labels }) => {
    if (labels["phi.heavy"] === "") events.emit("clear");
    throw new Error("unavailable");
  } });
  t.after(() => hc.close());
  await withEnv({ HC_TERMINAL_SOCKET: hc.socket, HC_TERMINAL_ID: "t7" }, async () => {
    const clear = once(events, "clear");
    const remote = new RemoteSession("user@box");
    const tool = createRemoteToolDefinitions(remote, stub.root).find(tool => tool.name === "bash")!;
    const result = await tool.execute("remote", { command: "echo hello", heavy: true }, undefined, undefined, fakeContext({ cwd: stub.root }));
    await clear;
    assert.equal(result.isError, undefined);
    const state = JSON.parse(hc.calls[1].params.labels["phi.heavy"]);
    assert.equal(state.host, "box");
    assert.equal(state.jobs[0].running, true);
  });
});
