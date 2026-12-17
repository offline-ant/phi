// `phi install-app`, `phi update` and `phi app` outside a desktop, with a fake herdr-app.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

const root = path.join(import.meta.dirname, "../..");
const phi = path.join(root, "bin/phi");

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phi-app-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "herdr-app"), `#!/bin/sh\necho "$*" >>"${dir}/herdr-app.log"\n`, { mode: 0o755 });
  // No Herdr app window runs for this user in the test.
  fs.writeFileSync(path.join(bin, "pgrep"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_STATE_HOME: path.join(dir, "state"), HERDR_APP_HOME: path.join(dir, "herdr-app") };
  const run = (args: string[], program = phi) => spawnSync(program, args, { env, encoding: "utf8", timeout: 15_000 });
  return { dir, run };
}

test("install-app copies the layout and mods from the checkout and checks each mod", (t) => {
  const { dir, run } = setup(t);
  const result = run(["install-app"]);
  assert.equal(result.status, 0, result.stderr);
  for (const file of ["layouts/phi.json", "mods/phi-tabs/main.js", "mods/phi-pane/dictation.js", "mods/phi-usage/main.js", "mods/phi-spaces/main.js", "mods/phi-chrome/main.js", "mods/phi-agents/play.svg"]) {
    assert.ok(fs.existsSync(path.join(dir, "herdr-app", file)), file);
  }
  const checks = fs.readFileSync(path.join(dir, "herdr-app.log"), "utf8").trim().split("\n");
  const mods = fs.readdirSync(path.join(root, "herdr-app/mods"));
  assert.deepEqual(checks.sort(), mods.map((mod) => `check ${path.join(dir, "herdr-app/mods", mod)}`).sort());
  assert.equal(fs.readFileSync(path.join(dir, "config/phi/source"), "utf8").trim(), fs.realpathSync(root));
});

test("update replaces a copied phi with the source's, remembering the source", (t) => {
  const { dir, run } = setup(t);
  const copy = path.join(dir, "bin", "phi");
  // An installed copy outside any checkout, older than the source's.
  fs.writeFileSync(copy, `${fs.readFileSync(phi, "utf8")}# an older copy\n`, { mode: 0o755 });
  const result = run(["update", root], copy);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(copy, "utf8"), fs.readFileSync(phi, "utf8"));
  assert.equal(run(["update"], copy).status, 0, "the saved source is used again");
});

test("app refuses outside a desktop session, before starting anything", (t) => {
  const { dir, run } = setup(t);
  const result = run(["app"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no desktop session here .* not over su or ssh/);
  assert.ok(!fs.existsSync(path.join(dir, "state/phi")));
});
