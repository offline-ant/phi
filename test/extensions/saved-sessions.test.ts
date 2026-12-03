import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const SCRIPT = path.resolve(import.meta.dirname, "../../skills/saved-sessions/search.ts");

function save(archive: string, cwd: string, text: string, name?: string): string {
  const session = SessionManager.create(cwd, archive);
  session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  if (name) session.appendSessionInfo(name);
  const file = session.getSessionFile()!;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [session.getHeader(), ...session.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return file;
}

test("search lists the project's sessions by name or text, --all every folder, without transcripts", (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "phi-sessions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const archive = path.join(root, "archive");
  const project = path.join(root, "project");
  const other = path.join(root, "other");
  fs.mkdirSync(project);
  fs.mkdirSync(other);
  const plan = save(archive, project, "Write the migration plan", "Migration");
  save(archive, project, "Unrelated work");
  const elsewhere = save(archive, other, "Another migration plan");
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [SCRIPT, ...args, "--session-dir", archive], { cwd: project, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as Array<Record<string, unknown>>;
  };
  const local = run("migration");
  assert.deepEqual(local.map((row) => row.path), [plan]);
  assert.equal(local[0].name, "Migration");
  assert.deepEqual(Object.keys(local[0]).sort(), ["cwd", "id", "modified", "name", "path"]);
  assert.deepEqual(run("migration", "--all").map((row) => row.path).sort(), [plan, elsewhere].sort());
  assert.equal(run().length, 2);
});
