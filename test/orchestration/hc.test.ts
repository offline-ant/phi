import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { hcClient, HcError, hcExec, hcPlace, hcTerminal, isHcError } from "../../lib/hc.ts";
import { localMachine, remoteMachine } from "../../extensions/orchestration/machine.ts";
import { fakeHc, FakeHcError, tempDir } from "./fakes.ts";

test("hc calls answer results and refusals with their kind", async (t) => {
  const fake = await fakeHc({
    hello: () => ({ core: { id: "c1", name: "box" }, version: "0.1.23" }),
    "terminal.get": ({ terminal }) => { throw new FakeHcError("not_found", `no terminal "${terminal}"`); },
  });
  t.after(() => fake.close());
  const hc = hcClient(fake.socket);
  assert.equal((await hc.call<{ version: string }>("hello", { generation: 1 })).version, "0.1.23");
  await assert.rejects(hc.call("terminal.get", { terminal: "t9" }), (error: unknown) => isHcError(error, "not_found") && error instanceof HcError);
  assert.equal(await hcTerminal(hc, "t9"), undefined, "a removed terminal is undefined, not an error");
  await assert.rejects(hc.call("nope", {}), /no fake for nope/);
});

test("hcPlace needs both hc terminal variables", () => {
  assert.equal(hcPlace({ HC_TERMINAL_ID: "t1" }), undefined);
  assert.equal(hcPlace({ HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/x.sock" })?.terminal, "t1");
});

test("machine.exec output is decoded and a remote machine reads files through it", async (t) => {
  const fake = await fakeHc({
    "machine.exec": ({ argv, input }) => {
      // Run the script here, as the remote machine would.
      const result = spawnSync(argv[0], argv.slice(1), { input: input ? Buffer.from(input, "base64") : undefined });
      return { code: result.status, stdout: result.stdout.toString("base64"), stderr: result.stderr.toString("base64"), timed_out: false, ms: 1, truncated: false };
    },
  });
  t.after(() => fake.close());
  const hc = hcClient(fake.socket);
  const exec = await hcExec(hc, { argv: ["sh", "-c", "printf 'a\\0b'; exit 3"] });
  assert.deepEqual([exec.code, [...exec.stdout]], [3, [97, 0, 98]]);

  const remote = remoteMachine(hc, "box");
  const dir = await remote.tempDir("phi-remote-");
  try {
    await remote.writeText(`${dir}/sub/a.txt`, "héllo\nworld");
    assert.deepEqual(await remote.readTexts([`${dir}/sub/a.txt`, `${dir}/missing`]), ["héllo\nworld", undefined]);
    assert.equal(await remote.size(`${dir}/sub/a.txt`), Buffer.byteLength("héllo\nworld"));
    assert.equal(await remote.size(`${dir}/missing`), undefined);
    assert.equal((await remote.readRange(`${dir}/sub/a.txt`, 7, 12)).toString(), "world");
    assert.equal(await remote.directory("sub", dir), `${dir}/sub`);
    await assert.rejects(remote.directory("nope", dir), /On box/);
    assert.deepEqual(await localMachine.readTexts([`${dir}/sub/a.txt`]), ["héllo\nworld"], "the same files, read here");
  } finally {
    await remote.remove(dir);
  }
  assert.equal(await localMachine.size(dir), undefined);
});

test("the local machine resolves folders and refuses non-directories", async () => {
  const dir = tempDir();
  assert.equal(await localMachine.directory(undefined, dir), dir);
  await assert.rejects(localMachine.directory("missing", dir), /Not a directory/);
});
