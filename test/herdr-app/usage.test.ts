// Exercise the tab and sidebar mods with a simulated Herdr window and remote CPU counters.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

function source(file: string) {
  return readFileSync(new URL(`../../herdr-app/mods/${file}.js`, import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace(/^export (default )?/gm, "");
}

// Record visible text and icons, not GPUI layout.
function ui() {
  const output: string[] = [];
  function element() {
    const el: object = new Proxy({}, {
      get: (_, method) => (value: unknown, apply: (el: object) => void) => {
        if (method === "when" && value) apply(el);
        if (method === "child" && typeof value === "string") output.push(value);
        return el;
      },
    });
    return el;
  }
  return { output, div: element, h_flex: element, v_flex: element, svg: element,
    image(icon: string) { output.push(icon); return element(); } };
}

test("the quota chip keeps a separate icon and peak per Claude login, in order", () => {
  const view = ui();
  const accounts = ["claude a", "claude b", "codex"].map((label, i) => ({
    label, windows: [{ usedPercent: 70 - i }, { usedPercent: 20 }],
  }));
  runInNewContext(`${source("phi-tabs/usage")}\nusageChip({});`, {
    ...view, shared: () => ({ accounts, fetchedAt: Date.now() / 1000 }),
  });
  assert.deepEqual(view.output, ["icons/claude.svg", "70%", "icons/claude.svg", "69%", "icons/codex.svg", "68%"]);
});

test("remote headers: separate current and rolling CPU, no polling offline, locally or hidden", async () => {
  const view = ui();
  let tick = 0, visible = true;
  const calls: string[] = [];
  const tasks: Promise<void>[] = [];
  const cx = {
    spawn(task: (context: object) => Promise<void>) { tasks.push(task(cx)); },
    notify() {}, timer: { every(ms: number, fn: (context: object) => void) { if (ms === 3000) poll = fn; } },
  };
  let poll: (context: object) => void;
  const remotes = [{ name: "a", state: "connected" }, { name: "b", state: "connected" }, { name: "c", state: "asleep" }];
  const spaces = runInNewContext(`${source("phi-spaces/cpu")}\n${source("phi-spaces/main")}
    const view = new Spaces(); view.init({}, cx); view;`, {
    ...view, cx, View: class {}, ScrollHandle: { new() {} }, localStorage: { getItem() {} },
    spaces: () => [], panes: () => [], shared() {}, checking: () => false, theme: () => ({}),
    layout: () => ({ id: "sidebar", size: { px: 268 } }), window: () => ({ visible }),
    hc: async () => ({ code: 0, stdout: JSON.stringify({ machines: remotes }) }),
    machines: () => [{ name: null, layout: "ready" }, ...remotes.map(m => ({
      name: m.name, layout: m.state === "connected" ? "ready" : "unavailable",
    }))],
    Date: { now: () => tick * 3000 },
    exec: async (_command: string, _args: string[], { on }: { on: string }) => {
      calls.push(on);
      if (on === "b" && tick === 21) throw new Error("offline");
      // 100 ticks per interval. Host a goes from 100% to 0%; b stays at 25%.
      const busy = on === "a" ? Math.min(tick, 10) * 100 : tick * 25;
      const idle = tick * 100 - busy;
      return { code: 0, stdout: `${on === "a" ? "server" : on}\ncpu  ${busy} 0 0 0 ${idle} 0 0 0 ${busy} 0\n` };
    },
  });
  async function render() {
    if (tick) poll(cx);
    await Promise.all(tasks.splice(0));
    view.output.length = 0;
    spaces.render();
    return view.output.join(" ");
  }
  assert.match(await render(), /a · server – –/);
  assert.deepEqual(calls, ["a", "b"]);
  for (tick = 1; tick < 20; tick++) await render();
  assert.match(await render(), /a · server 0% 50% .*b 25% 25%/);
  tick++;
  assert.match(await render(), /a · server 0% 45% .*b – –/);
  visible = false;
  calls.length = 0;
  assert.doesNotMatch(await render(), /%/);
  assert.deepEqual(calls, []);
  visible = true;
  assert.match(await render(), /a · server – –/);
});
