import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { localMachine } from "../../extensions/orchestration/machine.ts";
import { capturedArgv, commandOutput, lastPromptMark, outputSince, parseOutput, plainLine, promptReporting, promptWarning, scanOutput, type Log } from "../../extensions/orchestration/panel-output.ts";
import { tempDir } from "./fakes.ts";

const A = "\x1b]133;A\x07", B = "\x1b]133;B\x07", C = "\x1b]133;C;cmdline_url=ls%20-l\x07";
const D = (status: number) => `\x1b]133;D;${status}\x07`;

function logWith(text: string): Log {
  const file = `${tempDir()}/output.log`;
  fs.writeFileSync(file, text);
  return { machine: localMachine, file };
}

test("plain lines drop control sequences and keep the last carriage-return overwrite", () => {
  assert.equal(plainLine("\x1b[31mred\x1b[0m"), "red");
  assert.equal(plainLine("10%\r50%\r100%\r"), "100%");
  const chunk = parseOutput(Buffer.from(`Script started on x\nhello\n${A}$ ${B}\nScript done on y [COMMAND_EXIT_CODE="3"]\npartial`), 0);
  assert.deepEqual(chunk.lines.map((line) => line.text), ["hello", "$ "]);
  assert.equal(chunk.exitStatus, 3);
  assert.equal(chunk.partial?.text, "partial");
  assert.deepEqual(chunk.marks.map((mark) => mark.kind), ["A", "B"]);
});

test("a command typed at a marked prompt is followed to its end and exit status", async () => {
  const prompt = `${A}$ ${B}`;
  const before = `${prompt}`;
  const log = logWith(`${before}ls -l\r\n${C}file-a\r\nfile-b\r\n${D(2)}${prompt}`);
  const input = Buffer.byteLength(before);
  assert.equal((await promptReporting(log, input)).kind, "prompt");
  const scan = await scanOutput(log, input, undefined, input);
  assert.deepEqual(scan.found?.outcome, { kind: "prompt", status: 2 });
  assert.equal(await commandOutput(log, input, scan.found!.end), "file-a\nfile-b");
  const matched = await scanOutput(log, input, /file-b/, undefined);
  assert.deepEqual(matched.found?.outcome, { kind: "matched", line: "file-b" });
  assert.equal((await lastPromptMark(log, fs.statSync(log.file).size))?.status, 2);
});

test("input to a command a marked shell started is reported as going to that program", async () => {
  const log = logWith(`${A}$ ${B}ssh box\r\n\x1b]133;C;cmdline_url=ssh%20box\x07remote$ `);
  const reporting = await promptReporting(log, fs.statSync(log.file).size);
  assert.equal(reporting.kind, "program");
  assert.match(promptWarning(reporting)!, /`ssh box`/);
  assert.match(promptWarning({ kind: "none" })!, /no OSC 133 prompt marks/);
  assert.equal(promptWarning({ kind: "prompt" }), undefined);
  assert.equal(await outputSince(log, 0, fs.statSync(log.file).size), "$ ssh box\nremote$ ");
});

test("the capture wrapper runs the command under script and records its exit code", async () => {
  const dir = tempDir();
  const log = `${dir}/output.log`;
  const argv = capturedArgv(log, "echo out-$((40+2)); exit 4");
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(argv[0], argv.slice(1), { cwd: dir, env: { ...process.env, SHELL: "/usr/bin/fish" }, input: "" });
  assert.equal(result.status, 4, result.stderr.toString());
  const scan = await scanOutput({ machine: localMachine, file: log }, 0, /out-42/, undefined);
  assert.equal(scan.found?.outcome.kind, "matched");
});
