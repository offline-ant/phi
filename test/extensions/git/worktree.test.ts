import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext, type RegisteredCommand } from "@earendil-works/pi-coding-agent";
import worktree from "../../../extensions/git/worktree.ts";

/** A saved source session with an abandoned branch, the command and a cancelling switch. */
function prepare(t: TestContext) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "phi-worktree-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const repository = path.join(root, "repository");
  fs.mkdirSync(repository, { mode: 0o700 });
  const source = SessionManager.create(repository, path.join(root, "sessions"));
  const file = source.getSessionFile()!;
  const selected = source.appendCustomEntry("selected", {});
  source.appendCustomEntry("abandoned", {});
  source.branch(selected);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [source.getHeader(), ...source.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n", { flag: "wx", mode: 0o600 });
  let command: RegisteredCommand | undefined;
  const notifications: string[] = [];
  const opened: string[] = [];
  worktree({
    registerCommand: (_name: string, registered: RegisteredCommand) => { command = registered; },
    exec: async (_binary: string, args: string[]) => {
      if (args[0] === "rev-parse") return { code: 0, stdout: repository, stderr: "", killed: false };
      assert.deepEqual(args.slice(0, 2), ["worktree", "add"]);
      fs.mkdirSync(args[2]!, { mode: 0o700 });
      return { code: 0, stdout: "", stderr: "", killed: false };
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: repository, sessionManager: source, waitForIdle: async () => {},
    switchSession: async (destination: string) => { opened.push(destination); return { cancelled: true }; },
    ui: { notify: (message: string) => notifications.push(message) },
  } as unknown as ExtensionCommandContext;
  return { repository, source, file, selected, notifications, opened, run: () => command!.handler("feature", ctx) };
}

test("worktree forks the selected branch into the new worktree and leaves the source untouched", async (t) => {
  const input = prepare(t);
  const before = fs.readFileSync(input.file, "utf8");
  await input.run();
  assert.equal(input.opened.length, 1);
  const copied = SessionManager.open(input.opened[0]!);
  assert.equal(copied.getCwd(), `${input.repository}-feature`);
  assert.equal(copied.getHeader()!.parentSession, input.file);
  assert.notEqual(copied.getSessionId(), input.source.getSessionId());
  const entries = copied.getEntries();
  assert.equal(entries.at(-1)!.parentId, input.selected, "the selected branch is preserved, not the last abandoned entry");
  assert.ok(entries.some((entry) => entry.type === "custom" && entry.customType === "abandoned"), "other branches are retained");
  assert.equal(fs.readFileSync(input.file, "utf8"), before);
  assert.match(input.notifications.at(-1)!, /switch was cancelled/);
  assert.equal(fs.statSync(input.opened[0]!).mode & 0o777, 0o600);
});
