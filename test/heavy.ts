// Exercise real heavy slots in a private directory, never contending with a live agent on this machine.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

export function isolateHeavyLock(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "phi-heavy-"));
  const previous = process.env.PHI_HEAVY_LOCK;
  process.env.PHI_HEAVY_LOCK = join(dir, "slot");
  const flock = execFileSync("which", ["flock"], { encoding: "utf8" }).trim();
  // As heavy_run counts them on this host.
  const count = Math.max(1, Math.floor(Number(execFileSync("nproc", { encoding: "utf8" })) / 16));
  const slots = Array.from({ length: count }, (_, i) => join(dir, `slot.${i}.lock`));
  const holders: number[] = [];
  t.after(() => {
    for (const pid of holders) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
    if (previous === undefined) delete process.env.PHI_HEAVY_LOCK;
    else process.env.PHI_HEAVY_LOCK = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  /** Slots nobody holds now. */
  const free = () => slots.filter((slot) => spawnSync(flock, ["-n", slot, "true"]).status === 0).length;
  return {
    dir, slots, free,
    /** Hold these slots from another process until the returned release. */
    async hold(paths: string[]) {
      const pids = paths.map((slot) => spawn(flock, ["--close", slot, "sleep", "60"], { stdio: "ignore", detached: true }).pid!);
      holders.push(...pids);
      const target = free() - paths.length;
      for (let i = 0; i < 200 && free() > target; i++) await delay(10);
      return () => { for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } } };
    },
  };
}
