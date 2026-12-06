import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { changedFiles, literalPaths, snapshotFiles } from "../../../extensions/safety/file-changes.ts";

function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "phi-file-changes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("literal paths include shell arguments, quoted paths, Python strings, bare script names and cd destinations", () => {
  const cwd = "/project";
  const command = `cd 'a b' && sed -i 's/old/new/' file.rs
python - <<'PY'
from pathlib import Path
Path("/tmp/example.py").write_text("hello")
Path("script with spaces").write_text("#!/bin/bash")
Path("relative.py").write_text("pass")
PY
cat > /tmp/example.py
`;
  const paths = literalPaths(command, cwd);
  for (const file of ["/project/a b/file.rs", "/tmp/example.py", "/project/a b/script with spaces", "/project/a b/relative.py"]) {
    assert.ok(paths.has(file), file);
  }
  const bare = literalPaths("cd scripts && cat > install <<'EOF'\n#!/bin/sh\nEOF\ncat > next <<-END\n\t#!/bin/sh\n\tEND", cwd);
  assert.ok(bare.has("/project/scripts/install"));
  assert.ok(bare.has("/project/scripts/next"));
  const subshells = literalPaths("(cd first; cat > one.py); (cd second; cat > two.py)", cwd);
  assert.ok(subshells.has("/project/first/one.py"));
  assert.ok(subshells.has("/project/second/two.py"));
  const dynamic = literalPaths('cat literal.py "$DIR/dynamic.py" "${DIR}/variable.py" src/*.rs src/[ab].py', cwd);
  assert.ok(dynamic.has("/project/literal.py"));
  assert.ok(!dynamic.has("/project/dynamic.py") && !dynamic.has("/variable.py") && !dynamic.has("/project/src/a.rs"));
});

test("only new or changed lintable regular files are returned, including new shebangs", (t) => {
  const dir = workspace(t);
  const old = join(dir, "old.rs");
  const same = join(dir, "same.py");
  const deleted = join(dir, "deleted.py");
  const created = join(dir, "new.py");
  const script = join(dir, "install");
  const text = join(dir, "notes.txt");
  const folder = join(dir, "folder.py");
  writeFileSync(old, "a");
  writeFileSync(same, "unchanged");
  writeFileSync(deleted, "gone");
  writeFileSync(text, "start");
  writeFileSync(script, "previously not a script");
  mkdirSync(folder);

  const before = snapshotFiles("old.rs same.py deleted.py new.py install notes.txt folder.py", dir);
  writeFileSync(old, "b");
  writeFileSync(same, "unchanged"); // same content, even when metadata changes
  unlinkSync(deleted);
  writeFileSync(created, "print(1)\n");
  writeFileSync(script, "#!/bin/sh\necho ok\n");
  writeFileSync(text, "changed but not lintable");
  assert.deepEqual(changedFiles(before).sort(), [old, created, script].sort());
});

test("large lintable files use metadata, and a second snapshot does not repeat unchanged files", (t) => {
  const dir = workspace(t);
  const file = join(dir, "large.py");
  writeFileSync(file, Buffer.alloc(1024 * 1024 + 1));
  const before = snapshotFiles("large.py", dir);
  assert.deepEqual(changedFiles(before), []);
  writeFileSync(file, Buffer.alloc(1024 * 1024 + 2));
  assert.deepEqual(changedFiles(before), [file]);
  assert.deepEqual(changedFiles(snapshotFiles("large.py", dir)), []);
});
