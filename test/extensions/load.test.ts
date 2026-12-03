// Every general extension area loads through Pi's own loader, as `pi.extensions` lists them.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const ROOT = resolve(import.meta.dirname, "../..");
const AREAS = ["ask", "safety", "py", "session", "ui", "git", "context", "workboard", "document-flow-review"];

test("each area loads as TypeScript through Pi and registers its tools and commands", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "phi-load-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: join(directory, "agent"),
    settingsManager: SettingsManager.inMemory({
      packages: [{ source: ROOT, extensions: AREAS.map((area) => `extensions/${area}/index.ts`), skills: ["skills/saved-sessions"] }],
    }),
    noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const { errors, extensions } = loader.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, AREAS.length);
  const tools = new Set(extensions.flatMap((extension) => [...extension.tools.keys()]));
  const commands = new Set(extensions.flatMap((extension) => [...extension.commands.keys()]));
  for (const tool of ["ask", "bash", "edit", "write", "py", "prompt_history", "self_compact", "document_flow_review"]) assert.ok(tools.has(tool), tool);
  for (const command of ["tools", "cwd", "vim", "copy-quote", "git-commit", "worktree", "init-agents-md", "exec-lints", "new-workboard", "new-workflow", "ugo", "ugo-pause", "document-flow-review"]) {
    assert.ok(commands.has(command), command);
  }
  assert.ok(loader.getSkills().skills.some((skill) => skill.name === "saved-sessions"));
});
