import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { TSchemaOptions } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import bashExtension from "../../../extensions/safety/bash.ts";
import type { bashToolDefinition } from "../../../lib/bash-tool.ts";
import { isolateHeavyLock } from "../../heavy.ts";
import lints, { type FileLinter } from "../../../extensions/safety/lints.ts";

type BashTool = ReturnType<typeof bashToolDefinition>;
type ToolContext = Parameters<BashTool["execute"]>[4];

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
}

function extension(lint: FileLinter = () => []): BashTool[] {
  const tools: BashTool[] = [];
  bashExtension({ registerTool: (tool: BashTool) => tools.push(tool) } as unknown as ExtensionAPI, lint);
  return tools;
}

function workspace(t: TestContext): { root: string; agent: string; context(cwd?: string, trusted?: boolean): ToolContext } {
  const root = mkdtempSync(join(tmpdir(), "phi-bash-"));
  const agent = join(root, "agent");
  mkdirSync(agent);
  const previous = new Map(["PI_CODING_AGENT_DIR", "HOME", "BASH_ENV", "ENV"].map((name) => [name, process.env[name]]));
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.HOME = root;
  delete process.env.BASH_ENV;
  delete process.env.ENV;
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, agent, context: (cwd = root, trusted = true) => ({
    cwd,
    isProjectTrusted: () => trusted,
    model: undefined,
    sessionManager: { getSessionId: () => "bash-fixture", getSessionFile: () => undefined },
  } as unknown as ToolContext) };
}

test("local registration advertises and applies the optional timeout policy", async (t) => {
  const fixture = workspace(t);
  const [tool] = extension();
  assert.equal(tool.name, "bash");
  assert.equal(tool.parameters.properties.heavy.type, "boolean");
  assert.equal((tool.parameters.properties.timeout as unknown as TSchemaOptions).description, "Seconds. Default: 900 (15 minutes).");
  assert.deepEqual(tool.parameters.required, ["command"]);
  const timer = t.mock.method(globalThis, "setTimeout");
  const result = await tool.execute("default", { command: "printf default" }, undefined, undefined, fixture.context());
  assert.equal(text(result), "default");
  assert.ok(timer.mock.calls.some((call) => call.arguments[1] === 900_000));
  timer.mock.resetCalls();
  const explicit = await tool.execute("explicit", { command: "printf explicit", timeout: 42 }, undefined, undefined, fixture.context());
  assert.equal(text(explicit), "explicit");
  assert.ok(timer.mock.calls.some((call) => call.arguments[1] === 42_000));
  assert.ok(!timer.mock.calls.some((call) => call.arguments[1] === 900_000));
});

test("each call respects current cwd, shell settings, prefix and project trust", async (t) => {
  const fixture = workspace(t);
  const shell = (label: string) => {
    const file = join(fixture.root, `${label}.sh`);
    writeFileSync(file, `#!/bin/sh\nexport TEST_SHELL=${label}\nexec /bin/bash "$@"\n`, { mode: 0o700 });
    return file;
  };
  writeFileSync(join(fixture.agent, "settings.json"), JSON.stringify({
    shellPath: shell("global"), shellCommandPrefix: "export TEST_PREFIX=global",
  }));
  const [tool] = extension();
  const command = 'printf "%s|%s|%s|%s" "$PWD" "$TEST_SHELL" "$TEST_PREFIX" "$PI_SESSION_ID"';
  for (const label of ["first", "second"]) {
    const cwd = join(fixture.root, label);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({
      shellPath: shell(label), shellCommandPrefix: `export TEST_PREFIX=${label}`,
    }));
    const result = await tool.execute(label, { command }, undefined, undefined, fixture.context(cwd));
    assert.equal(text(result), `${cwd}|${label}|${label}|bash-fixture`);
    const untrusted = await tool.execute("untrusted", { command }, undefined, undefined, fixture.context(cwd, false));
    assert.equal(text(untrusted), `${cwd}|global|global|bash-fixture`);
  }
});

test("local streaming, failure status, native timeout and cancellation stay intact", async (t) => {
  const fixture = workspace(t);
  const [tool] = extension();
  const ctx = fixture.context();
  const failed = await tool.execute("failure", { command: "printf out; exit 7" }, undefined, undefined, ctx);
  assert.equal(failed.isError, true);
  assert.match(text(failed), /out\n+Command exited with code 7/);
  assert.equal((failed.structuredContent as { exit_code: number }).exit_code, 7);
  await assert.rejects(tool.execute("invalid", { command: "exit 0", timeout: 0 }, undefined, undefined, ctx), /Invalid timeout/);

  const command = `printf started; exec ${JSON.stringify(process.execPath)} -e 'setInterval(() => {}, 1000)'`;
  await assert.rejects(tool.execute("timeout", { command, timeout: 0.05 }, undefined, undefined, ctx), /started\n+Command timed out after 0.05 seconds/);
  const controller = new AbortController();
  const updates: string[] = [];
  await assert.rejects(tool.execute("abort", { command }, controller.signal, (update) => {
    const output = text(update);
    updates.push(output);
    if (output.includes("started")) controller.abort();
  }, ctx), /started\n+Command aborted/);
  assert.ok(updates.some((output) => output.includes("started")));
});

test("heavy calls queue across agents without consuming timeout; a dying agent frees its slot", async (t) => {
  const fixture = workspace(t);
  const heavy = isolateHeavyLock(t);
  const [tool] = extension();
  // A different Pi process, killed without giving JS a chance to clean up.
  const agent = spawn(process.execPath, ["--input-type=module", "-e", `
    import { bashToolDefinition } from "${import.meta.resolve("../../../lib/bash-tool.ts")}";
    const tool = bashToolDefinition(process.cwd(), { exposeSessionEnvironment: false });
    await tool.execute("holder", { command: "echo ready; exec sleep 60", heavy: true },
      undefined, update => { if (update.content.length) console.log(update.content[0].text); }, {});
  `], { cwd: fixture.root, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { agent.kill("SIGKILL"); });
  const [ready] = await once(agent.stdout, "data");
  assert.match(String(ready), /ready/);
  // The agent took the first slot; another process holds the rest.
  const release = await heavy.hold(heavy.slots.slice(1));
  assert.equal(heavy.free(), 0);

  const status = new Map<string, string | undefined>();
  const ctx = Object.assign(fixture.context(), {
    hasUI: true, ui: { setStatus: (key: string, value: string | undefined) => status.set(key, value) },
  });
  const timer = t.mock.method(globalThis, "setTimeout");
  const pending = tool.execute("pending", { command: "printf done", timeout: 42, heavy: true }, AbortSignal.timeout(5000), undefined, ctx);
  const cancel = new AbortController();
  const skipped = tool.execute("skipped", { command: "touch unwanted", heavy: true }, cancel.signal, undefined, ctx);
  const light = await tool.execute("light", { command: "printf light" }, undefined, undefined, ctx);
  assert.equal(text(light), "light");
  cancel.abort();
  await assert.rejects(skipped, /Command aborted/);
  assert.deepEqual([...status.values()].filter(Boolean), ["Waiting for a heavy slot"]);
  assert.ok(!timer.mock.calls.some((call) => call.arguments[1] === 42_000));
  agent.kill("SIGKILL");
  assert.equal(text(await pending), "done");
  assert.ok(timer.mock.calls.some((call) => call.arguments[1] === 42_000));
  assert.deepEqual([...status.values()].filter(Boolean), []);
  release();
  for (let i = 0; i < 100 && heavy.free() < heavy.slots.length; i++) await delay(10);
  assert.equal(heavy.free(), heavy.slots.length);
  assert.ok(!existsSync(join(fixture.root, "unwanted")));
});

test("heavy bash respects the configured shell, exit status, timeout and running cancellation", async (t) => {
  const fixture = workspace(t);
  const heavy = isolateHeavyLock(t);
  const [tool] = extension();
  const ctx = fixture.context();
  writeFileSync(join(fixture.agent, "settings.json"), JSON.stringify({ shellCommandPrefix: "export PREFIX=ok" }));
  const failed = await tool.execute("failure", { command: 'printf "%s" "$PREFIX $PI_SESSION_ID" >&2; exit 7', heavy: true }, undefined, undefined, ctx);
  assert.equal(failed.isError, true);
  assert.match(text(failed), /ok bash-fixture\n+Command exited with code 7/);
  const command = "echo started; exec sleep 15";
  await assert.rejects(tool.execute("timeout", { command, heavy: true, timeout: 0.1 }, undefined, undefined, ctx), /Command timed out after 0.1 seconds/);
  const controller = new AbortController();
  await assert.rejects(tool.execute("abort", { command, heavy: true }, controller.signal, (update) => {
    if (text(update).includes("started")) controller.abort();
  }, ctx), /started\n+Command aborted/);
  assert.equal(heavy.free(), heavy.slots.length);
});

test("heavy commands run side by side up to the host's slot count, and nested work sees PHI_HEAVY", async (t) => {
  const fixture = workspace(t);
  const heavy = isolateHeavyLock(t);
  const [tool] = extension();
  const ctx = fixture.context();
  const stop = new AbortController();
  const running = heavy.slots.map((_, i) => tool.execute(`run${i}`, { command: `echo "$PHI_HEAVY" > held${i}; exec sleep 15`, heavy: true }, stop.signal, undefined, ctx));
  const settled = Promise.allSettled(running);
  t.after(() => stop.abort());
  for (let i = 0; i < 200 && heavy.slots.some((_, n) => !existsSync(join(fixture.root, `held${n}`))); i++) await delay(10);
  assert.equal(heavy.free(), 0, "every slot is in use");
  assert.equal(readFileSync(join(fixture.root, "held0"), "utf8"), "1\n");
  const queued = tool.execute("queued", { command: "printf third", heavy: true }, undefined, undefined, ctx);
  await delay(300);
  stop.abort();
  await settled;
  assert.equal(text(await queued), "third");
});

test("heavy bash notes background processes that outlive the call without the lock", async (t) => {
  const fixture = workspace(t);
  isolateHeavyLock(t);
  const [tool] = extension();
  const left = await tool.execute("bg", { command: "sleep 2 >/dev/null 2>&1 & echo $! > pid; echo started", heavy: true }, undefined, undefined, fixture.context());
  assert.match(text(left), /started\n+phi: background processes run on without a heavy slot/);
  process.kill(Number(readFileSync(join(fixture.root, "pid"), "utf8")));
  const clean = await tool.execute("fg", { command: "echo done", heavy: true }, undefined, undefined, fixture.context());
  assert.equal(text(clean), "done\n");
});

test("a broken lock fails instead of running unlocked", async (t) => {
  const fixture = workspace(t);
  const heavy = isolateHeavyLock(t);
  process.env.PHI_HEAVY_LOCK = join(heavy.dir, "missing", "slot");
  const [tool] = extension();
  await assert.rejects(tool.execute("locked", { command: "touch unwanted", heavy: true }, undefined, undefined, fixture.context()),
    /Cannot take a heavy slot: .*No such file or directory/);
  assert.ok(!existsSync(join(fixture.root, "unwanted")));
});

test("bash lints changed literal files, preserves stdout and the command's exit status", async (t) => {
  const fixture = workspace(t);
  const checked: string[] = [];
  const [tool] = extension((absolutePath, filePath) => {
    checked.push(absolutePath);
    return [{ source: "python-ty", filePath, summary: "Type error", diagnostics: ["diagnostic"] }];
  });
  const sub = join(fixture.root, "sub");
  mkdirSync(sub);
  const old = join(sub, "old.py");
  const unchanged = join(sub, "unchanged.py");
  const created = join(fixture.root, "new file.py");
  writeFileSync(old, "x = 1\n");
  writeFileSync(unchanged, "x = 0\n");
  const command = `cd sub && sed -i 's/1/2/' old.py && cat unchanged.py >/dev/null
cat > '${created}' <<'PY'
x = "text"
PY
printf stdout; exit 7`;
  const result = await tool.execute("changed", { command }, undefined, undefined, fixture.context());
  assert.deepEqual(checked.sort(), [created, old].sort());
  assert.equal(result.isError, true);
  assert.match(text(result), /Command exited with code 7/);
  assert.match(text(result), /AUTOMATED TOOL WARNING/);
  const structured = result.structuredContent as { output: string; exit_code: number; lintWarnings: { filePath: string }[] };
  assert.equal(structured.output, "stdout");
  assert.equal(structured.exit_code, 7);
  assert.deepEqual(structured.lintWarnings.map((warning) => warning.filePath).sort(), [created, old].sort());

  checked.length = 0;
  const read = await tool.execute("unchanged", { command: "cd sub && cat old.py" }, undefined, undefined, fixture.context());
  assert.deepEqual(checked, []);
  assert.equal(text(read), "x = 2\n");
  assert.deepEqual(read.structuredContent, { output: "x = 2\n", truncated: false, exit_code: 0, wall_time_seconds: (read.structuredContent as { wall_time_seconds: number }).wall_time_seconds });
});

test("bash sends inline Python writes and extensionless shell scripts to the shared linters", async (t) => {
  const fixture = workspace(t);
  const lint = lints({ on: () => undefined, registerTool: () => undefined } as unknown as ExtensionAPI);
  const [tool] = extension(lint);
  const python = join(fixture.root, "typed.py");
  const script = join(fixture.root, "install");
  const command = `python3 - <<'PY'
from pathlib import Path
Path(${JSON.stringify(python)}).write_text('value: int = "text"\\n')
PY
cat > '${script}' <<'SH'
#!/bin/sh
echo $1
SH
printf done`;
  const result = await tool.execute("linters", { command }, undefined, undefined, fixture.context());
  const structured = result.structuredContent as { output: string; lintWarnings: { source: string; filePath: string }[] };
  assert.equal(structured.output, "done");
  assert.deepEqual(structured.lintWarnings.map(({ source, filePath }) => [source, filePath]).sort(), [
    ["python-ty", python], ["shellcheck", script],
  ]);
  assert.match(text(result), /\[python-ty\]/);
  assert.match(text(result), /\[shellcheck\]/);
});
