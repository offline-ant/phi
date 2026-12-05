// Opt-in lane against a real, disposable hc core (never the user's) and real Pi with a faux model:
//   REAL_HC=1 node scripts/test.mjs test/orchestration/real-hc.test.ts
// `hc` from PATH, or REAL_HC_BIN (the runner drops HC_* and PHI_* variables).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { hcClient, hcTerminal } from "../../lib/hc.ts";
import { localMachine } from "../../extensions/orchestration/machine.ts";
import panelTools from "../../extensions/orchestration/panels.ts";
import { PROMPT_INTEGRATION } from "../../extensions/orchestration/panel-output.ts";
import { artifact, workerPrompt, type WorkerRequest } from "../../extensions/orchestration/protocol.ts";
import { runWorker } from "../../extensions/orchestration/runner.ts";
import { prepareSession, workerEntries } from "../../extensions/orchestration/session.ts";
import waitTool from "../../extensions/orchestration/wait.ts";
import { fakeContext, fakePi, tempDir, withEnv } from "./fakes.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const piCli = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

test("a real worker and panel in a disposable hc core", { skip: process.env.REAL_HC !== "1", timeout: 60_000 }, async (t) => {
  const execute = promisify(execFile);
  const home = tempDir("phi-real-hc-");
  const binary = process.env.REAL_HC_BIN || "hc";
  const env = {
    HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", HC_SESSION: "phi-test",
    XDG_STATE_HOME: path.join(home, "state"), XDG_RUNTIME_DIR: path.join(home, "run"), XDG_CONFIG_HOME: path.join(home, "config"),
  };
  fs.mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
  t.after(async () => {
    await execute(binary, ["server", "stop"], { env }).catch(() => undefined);
    fs.rmSync(home, { recursive: true, force: true });
  });
  await execute(binary, ["server", "start"], { env });
  const socket = path.join(env.XDG_RUNTIME_DIR, "herdr-core", "phi-test.sock");
  assert.ok(fs.existsSync(socket), `the disposable core listens on ${socket}`);
  const hc = hcClient(socket);
  const parent = (await hc.call<{ address: string }>("terminal.run", { argv: ["sleep", "300"], cwd: home, no_parent: true, no_notify: true })).address;

  // Worker: real Pi with the faux model and this checkout's orchestration extension.
  const agentDir = path.join(home, "agent");
  const cwd = path.join(home, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const prepared = prepareSession({ cwd, sessionDir: path.join(agentDir, "sessions"), extra: (session) => workerEntries(session, { tool: "do", context: "project" }, "test", "full") });
  fs.mkdirSync(path.dirname(prepared.sessionFile), { recursive: true });
  fs.writeFileSync(prepared.sessionFile, prepared.text);
  const artifactDir = tempDir("phi-worker-");
  const prompt = workerPrompt("retrospective", "Task:\n\nsay hello");
  const request: WorkerRequest = { id: "real", prompt, tools: ["read"], model: { provider: "fx", id: "one" }, thinkingLevel: "off", resultPolicy: "retrospective" };
  fs.writeFileSync(artifact(artifactDir, "request.json"), JSON.stringify(request));
  const result = await withEnv({ PHI_PI: piCli }, () => runWorker({
    hc, parent, machine: localMachine, id: "real", name: "do-real", title: "Real", cwd, sessionFile: prepared.sessionFile,
    args: ["--provider", "fx", "--model", "one", "--thinking", "off", "--offline", "--no-extensions",
      "-e", path.join(root, "test/orchestration/faux.ts"), "-e", path.join(root, "extensions/orchestration/index.ts")],
    env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" }, artifactDir, prompt,
  }, {}));
  assert.equal(result.result, "reply: say hello");
  assert.equal(result.retrospective, "everything was ok");
  const terminals = await hc.call<{ terminals: Array<{ labels: Record<string, string> }> }>("terminal.list", { all: true, labels: { phi: "worker" } });
  assert.equal(terminals.terminals.length, 0, "the finished worker removed its terminal");

  // Panel: a marked bash through the panel tools.
  const pi = fakePi();
  panelTools(pi.api);
  waitTool(pi.api);
  const ctx = fakeContext({ cwd });
  const tool = (name: string, params: unknown) => pi.state.tools.get(name).execute("id", params, undefined, undefined, ctx);
  await withEnv({ HC_TERMINAL_ID: parent, HC_TERMINAL_SOCKET: socket }, async () => {
    const started = await tool("panel-start", { name: "sh", command: `exec bash --noprofile --rcfile ${PROMPT_INTEGRATION.bash} -i` });
    await tool("wait", { panel: "sh", timeoutSeconds: 15 });
    const sent = await tool("panel-send", { name: "sh", text: "echo real-$((1+1)); exit 7" });
    assert.ok(["finished", "exited"].includes(sent.structuredContent.state), sent.content[0].text);
    assert.match(sent.structuredContent.output, /real-2/);
    const waited = await tool("wait", { panel: "sh", timeoutSeconds: 15 });
    assert.equal(waited.structuredContent.state, "exited");
    assert.equal(waited.structuredContent.exit_code, 7);
    await tool("panel-close", { name: "sh" });
    assert.equal(await hcTerminal(hc, started.structuredContent.terminal), undefined);
  });

  // A worker ends with its parent's program.
  await hc.call("terminal.kill", { terminal: parent });
});
