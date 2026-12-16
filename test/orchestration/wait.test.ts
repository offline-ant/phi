import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import waitTool from "../../extensions/orchestration/wait.ts";
import { CACHE_RELEASE_MS, RELEASE_SHORTCUT } from "../../extensions/orchestration/release.ts";
import { fakeContext, fakePi, tempDir, shared } from "./fakes.ts";

test("a file wait reads a file renamed over its path from the start", { timeout: 20_000 }, async () => {
  const dir = tempDir();
  const status = path.join(dir, "status.json");
  fs.writeFileSync(status, `{"state": "running"}\n`);
  const pi = fakePi();
  waitTool(pi.api, ...shared(pi.api));
  const ctx = fakeContext({ cwd: dir });
  let result: any;
  const waiting = pi.state.tools.get("wait").execute("id", { file: status, match: `"state": "succeeded"`, timeout: 10 }, undefined, undefined, ctx)
    .then((value: unknown) => { result = value; });
  // The finished status is longer than the running one, with its state before the old end.
  // Each replacement is a new file; links to the old ones keep their inodes from being reused.
  for (let i = 0; result === undefined; i++) {
    fs.writeFileSync(`${status}.tmp`, `{"state": "succeeded", "phase": "finished", "replacement": ${i}}\n`);
    fs.linkSync(status, path.join(dir, `old-${i}`));
    fs.renameSync(`${status}.tmp`, status);
    await delay(100);
  }
  await waiting;
  assert.equal(result.structuredContent.state, "matched");
  assert.match(result.structuredContent.matched_line, /^\{"state": "succeeded", "phase": "finished", "replacement": \d+\}$/);
});

test("the user releases a wait by clicking the line above the editor; the process goes on", async () => {
  const pi = fakePi();
  waitTool(pi.api, ...shared(pi.api));
  const ctx = fakeContext({ cwd: tempDir() });
  ctx.hasUI = true;
  let shown!: (factory: any) => void;
  const widget = new Promise<any>((resolve) => { shown = resolve; });
  ctx.ui.setWidget = (_key: string, factory: unknown) => { if (factory) shown(factory); };
  const waiting = pi.state.tools.get("wait").execute("w1", { pid: process.pid, timeout: 15 }, undefined, undefined, ctx);
  const component = (await widget)(undefined, { fg: (_color: string, text: string) => text });
  assert.deepEqual(component.render(80).map((line: string) => line.trimEnd()), [` [Continue] 1 wait  click, or ${RELEASE_SHORTCUT}`]);
  assert.ok(component.handleMouse({ type: "click", button: "left", x: 3, y: 0, screenX: 3, screenY: 0, width: 80, height: 1, shift: false, alt: false, ctrl: false }));
  const result = await waiting;
  assert.equal(result.structuredContent.state, "released");
  assert.match(result.content[0].text, /^Released: the user stopped waiting after \d+s\.\n\nNothing was stopped or cancelled\.$/);
});

test("the release shortcut releases every running wait at once", async () => {
  const pi = fakePi();
  waitTool(pi.api, ...shared(pi.api));
  const ctx = fakeContext({ cwd: tempDir() });
  const wait = (id: string): Promise<any> => pi.state.tools.get("wait").execute(id, { pid: process.pid, timeout: 15 }, undefined, undefined, ctx);
  const waiting = [wait("w1"), wait("w2")];
  await pi.state.shortcuts.get(RELEASE_SHORTCUT).handler(ctx);
  assert.deepEqual((await Promise.all(waiting)).map((result) => result.structuredContent.state), ["released", "released"]);
});

test("later calls of a released script fail, so a loop over them cannot spin, until the script ends", async () => {
  const pi = fakePi();
  waitTool(pi.api, ...shared(pi.api));
  const ctx = fakeContext({ cwd: tempDir() });
  const wait = async (id: string, script: string): Promise<{ result: Promise<any> }> => {
    await pi.emit("tool_call", { toolName: "wait", toolCallId: id, parentToolCallId: script }, ctx);
    return { result: (async () => pi.state.tools.get("wait").execute(id, { pid: process.pid, timeout: 2 }, undefined, undefined, ctx))() };
  };
  await pi.emit("tool_call", { toolName: "code", toolCallId: "s1" }, ctx);
  const first = await wait("s1/1", "s1");
  await pi.state.shortcuts.get(RELEASE_SHORTCUT).handler(ctx);
  assert.equal((await first.result).structuredContent.state, "released");
  await assert.rejects((await wait("s1/2", "s1")).result, /^Error: Not started: this script was released by the user\. End it\.$/);
  await pi.emit("tool_execution_end", { toolCallId: "s1" }, ctx);
  await pi.emit("tool_call", { toolName: "code", toolCallId: "s2" }, ctx);
  assert.equal((await (await wait("s2/1", "s2")).result).structuredContent.state, "timeout");
});

test("a running wait returns 45 minutes after the last model response, before the prompt cache expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const pi = fakePi();
  waitTool(pi.api, ...shared(pi.api));
  const ctx = fakeContext({ cwd: tempDir() });
  await pi.emit("message_end", { message: { role: "assistant" } }, ctx);
  t.mock.timers.tick(CACHE_RELEASE_MS - 60_000);
  let settled = false;
  const waiting = pi.state.tools.get("wait").execute("w1", { pid: process.pid, timeout: 3600 }, undefined, undefined, ctx)
    .finally(() => { settled = true; });
  t.mock.timers.tick(59_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!settled, "the wait runs on until the release time");
  t.mock.timers.tick(1000);
  const result = await waiting;
  assert.equal(result.structuredContent.state, "released");
  assert.equal(result.content[0].text, "Released before the prompt cache expires after 1m00s.\n\n"
    + "Nothing was stopped or cancelled. Wait again to keep waiting.");
});
