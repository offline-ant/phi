import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import waitTool from "../../extensions/orchestration/wait.ts";
import { fakeContext, fakePi, tempDir } from "./fakes.ts";

test("a file wait reads a file renamed over its path from the start", { timeout: 20_000 }, async () => {
  const dir = tempDir();
  const status = path.join(dir, "status.json");
  fs.writeFileSync(status, `{"state": "running"}\n`);
  const pi = fakePi();
  waitTool(pi.api);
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
