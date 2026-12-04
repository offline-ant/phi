// Run tests in a disposable home, without the caller's hc, Herdr or Pi session state.
// Usage: node scripts/test.mjs [path/to/x.test.ts ...]   (no arguments: every test/**/*.test.ts)
// Files run one at a time: the real-browser tests time out when several browsers start at once.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
function tests(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tests(path);
    return entry.name.endsWith(".test.ts") ? [path] : [];
  });
}
const files = process.argv.length > 2 ? process.argv.slice(2).map((file) => resolve(file)) : tests(join(root, "test"));
const home = mkdtempSync(join(tmpdir(), "phi-test-"));
const env = { ...process.env, HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), XDG_RUNTIME_DIR: home };
for (const name of Object.keys(env)) if (/^(HC_|HERDR_|PI_ORCHESTRATION_|PI_SESSION_|PHI_)/.test(name) || name === "PI_NESTED" || name === "PI_REMOTE") delete env[name];
try {
  const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", "--test-timeout=20000", ...files], { stdio: "inherit", env, cwd: root, timeout: 1_200_000 });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
