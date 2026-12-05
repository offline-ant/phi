import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";

const SCRIPT = path.resolve(import.meta.dirname, "../../skills/tighten-prose/prose.py");
const DRAFT = ["---", "title: Draft", "---", "", "# Heading", "", "Copying costs nothing. So sharing", "should be [easy](https://example.org/x). It is not.", "", "```sh", "not prose", "```", "", "- First item here.", "- Second item."].join("\n");

function run(t: test.TestContext, ...args: string[]) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "phi-prose-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "draft.md");
  fs.writeFileSync(file, DRAFT);
  return spawnSync("python3", [SCRIPT, args[0], file, ...args.slice(1)], { encoding: "utf8" });
}

test("rhythm plots words and syllables per sentence of each prose paragraph", (t) => {
  const result = run(t, "rhythm");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.stdout.trim().split("\n").map((line) => line.replace(/\s+/g, " ").trim()),
    ["[1]", "3w 5s ███ Copying costs nothing.…", "5w 7s █████ So sharing should be…", "3w 3s ███ It is not.…", "[2]", "3w 4s ███ - First item here.…", "2w 4s ██ - Second item.…"],
  );
  assert.equal(run(t, "rhythm", "2").stdout.trim().split("\n")[0], "[2]");
});

test("cuts asks the command once per paragraph with the whole text and reports in order", (t) => {
  const echo = ["-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(s.match(/WORK ON: \\[(\\d+)\\]/)[1], s.includes('[1] Copying') && s.includes('[2] - First')))"];
  const result = run(t, "cuts", "--", process.execPath, ...echo);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n").filter(Boolean), ["## [1] Copying costs nothing. So sharing should be easy. It is not.", "1 true", "## [2] - First item here.", "2 true"]);
});

test("cuts keeps the other answers and exits 1 when a call fails", (t) => {
  const flaky = ["-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{if(s.includes('WORK ON: [2]')){console.error('no quota');process.exit(3)}console.log('NONE')})"];
  const result = run(t, "cuts", "--", process.execPath, ...flaky);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /## \[1\][^\n]*\nNONE\n/);
  assert.match(result.stdout, /## \[2\][^\n]*\nFAILED: [^\n]*exited 3: no quota/);
  assert.match(result.stderr, /1 paragraph\(s\) got no answer/);
});
