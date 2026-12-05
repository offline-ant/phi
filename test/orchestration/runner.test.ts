import assert from "node:assert/strict";
import test from "node:test";
import { cliExtensionArgs } from "../../extensions/orchestration/runner.ts";

test("children here get this Pi's -e extensions, with paths made absolute and sources kept", () => {
  const argv = ["node", "cli.js", "-e", "./mipi/extensions/index.ts", "--model", "m", "--extension", "builtin:mcp", "-e", "/abs/x.ts", "prompt"];
  assert.deepEqual(cliExtensionArgs(argv, "/work"), ["-e", "/work/mipi/extensions/index.ts", "-e", "builtin:mcp", "-e", "/abs/x.ts"]);
  assert.deepEqual(cliExtensionArgs(["node", "cli.js", "--model", "m"], "/work"), []);
});
