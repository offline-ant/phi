// Exercise real flock, but never contend with a live agent on this machine.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export function isolateHeavyLock(t: TestContext) {
  const bin = mkdtempSync(join(tmpdir(), "phi-flock-"));
  const path = process.env.PATH;
  const flock = execFileSync("which", ["flock"], { encoding: "utf8" }).trim();
  const lock = join(bin, "lock");
  writeFileSync(join(bin, "flock"), `#!/bin/sh
[ "$1" = --close ] && [ "$2" = /tmp/phi-heavy.lock ] || exit 99
shift 2
exec "${flock}" --close "${lock}" "$@"
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = process.env.PATH!.replace(`${bin}:`, "");
    rmSync(bin, { recursive: true, force: true });
  });
  return { flock, lock, wrapper: join(bin, "flock") };
}
