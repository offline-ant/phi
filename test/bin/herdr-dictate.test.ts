import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("../../bin/herdr-dictate", import.meta.url));

// A pi-sound that records until standard input ends, as the real one does with a microphone.
const FAKE = `#!/usr/bin/env node
const mode = process.env.FAKE_MODE;
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
if (mode === "fail") { process.stderr.write("first\\nShared mic device: none connected\\n"); process.exit(1); }
if (mode === "args") { say({ type: "final", text: JSON.stringify(process.argv.slice(2)) }); process.exit(0); }
process.on("SIGINT", () => process.exit(130));
say({ type: "ready", device: "fake", backend: "fake" });
say({ type: "partial", text: "hello" });
say({ type: "partial", text: "hello world" });
process.stdin.on("end", () => { say({ type: "final", text: "hello world", send: mode === "send" }); process.exit(0); });
process.stdin.resume();
`;

type Env = NodeJS.ProcessEnv;
type Line = Record<string, any>;

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-dictate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "bin", "pi-sound"), FAKE, { mode: 0o755 });
  const env = { ...process.env, PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, XDG_RUNTIME_DIR: path.join(dir, "run") };
  return { env, state: path.join(dir, "run", "herdr-dictate") };
}

function start(env: Env, args: string[], extra: Env = {}) {
  const child = spawn(helper, args, { env: { ...env, ...extra } });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  const done = new Promise<{ code: number | null; lines: Line[] }>((resolve) => child.on("close", (code) => resolve({ code, lines: stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line) })));
  return { child, done };
}

function command(env: Env, args: string[]) {
  return new Promise<{ code: number | null; stdout: string }>((resolve) => {
    const child = spawn(helper, args, { env });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("close", (code) => resolve({ code, stdout: stdout.trim() }));
  });
}

async function until<T>(read: () => T): Promise<NonNullable<T>> {
  for (let i = 0; i < 200; i++) {
    const value = read();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
}

function readState(file: string): Line | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

test("a watcher sees the partial; stop transcribes; the files go", async (t) => {
  const { env, state } = setup(t);
  const { code, stdout: file } = await command(env, ["path", "p1"]);
  assert.equal(code, 0);
  assert.equal(file, path.join(state, "p1.json"));
  const run = start(env, ["run", "p1"], { FAKE_MODE: "send" });
  const seen = await until(() => { const s = readState(file); return s?.text === "hello world" ? s : null; });
  assert.equal(seen.ready, true);
  assert.equal((await command(env, ["stop", "p1"])).code, 0);
  const { code: exit, lines } = await run.done;
  assert.equal(exit, 0);
  assert.deepEqual(lines, [{ type: "final", text: "hello world", send: true }]);
  assert.deepEqual(fs.readdirSync(state), []);
});

test("cancel ends it without a result", async (t) => {
  const { env, state } = setup(t);
  const run = start(env, ["run", "p2"]);
  await until(() => readState(path.join(state, "p2.json"))?.ready);
  assert.equal((await command(env, ["cancel", "p2"])).code, 0);
  const { code, lines } = await run.done;
  assert.equal(code, 0);
  assert.deepEqual(lines, [{ type: "cancelled" }]);
  assert.deepEqual(fs.readdirSync(state), []);
});

test("one recording per ID; stop without one fails", async (t) => {
  const { env, state } = setup(t);
  assert.equal((await command(env, ["stop", "p3"])).code, 1);
  const run = start(env, ["run", "p3"]);
  await until(() => readState(path.join(state, "p3.json"))?.ready);
  const second = await start(env, ["run", "p3"]).done;
  assert.equal(second.code, 1);
  assert.match(second.lines[0].message, /already runs/);
  await command(env, ["stop", "p3"]);
  assert.equal((await run.done).code, 0);
});

test("dictate arguments pass through, an empty send word included", async (t) => {
  const { env } = setup(t);
  const { code, lines } = await start(env, ["run", "p4", "--send-word", ""], { FAKE_MODE: "args" }).done;
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(lines[0].text), ["dictate", "--send-word", ""]);
});

test("a failing pi-sound reports its last stderr line", async (t) => {
  const { env, state } = setup(t);
  const { code, lines } = await start(env, ["run", "p5"], { FAKE_MODE: "fail" }).done;
  assert.equal(code, 1);
  assert.deepEqual(lines, [{ type: "error", message: "Shared mic device: none connected" }]);
  assert.deepEqual(fs.readdirSync(state), []);
});

test("bad IDs and commands are usage errors", async (t) => {
  const { env } = setup(t);
  assert.equal((await command(env, ["run", "../x"])).code, 2);
  assert.equal((await command(env, ["stop", "p6", "extra"])).code, 2);
  assert.equal((await command(env, ["nope", "p6"])).code, 2);
});
