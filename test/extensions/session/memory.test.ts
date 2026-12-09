import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { SessionManager, type BeforeAgentStartEvent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import memory from "../../../extensions/session/memory.ts";

async function section(sessionManager: SessionManager): Promise<string | undefined> {
  let handler: ((event: BeforeAgentStartEvent, ctx: ExtensionContext) => unknown) | undefined;
  memory({ on: ((name: string, callback: typeof handler) => {
    assert.equal(name, "before_agent_start");
    handler = callback;
  }) as ExtensionAPI["on"] } as ExtensionAPI);
  const event = { systemPromptOptions: { sections: { other: "kept" } } } as unknown as BeforeAgentStartEvent;
  await handler!(event, { sessionManager } as unknown as ExtensionContext);
  assert.equal(event.systemPromptOptions.sections.other, "kept");
  return event.systemPromptOptions.sections.memory;
}

test("names the session-log folder, the same for every session in it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "phi-memory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manager = SessionManager.create("/work", dir);
  const file = manager.getSessionFile()!;
  assert.ok(file.startsWith(dir));
  const text = await section(manager);
  assert.equal(text, `Your sessions are logged as JSONL files in ${dirname(file)}. To find this conversation's own log, search the newest files there for a recent message of yours.`);
  assert.equal(await section(SessionManager.create("/work", dir)), text);
});

test("adds no section without a session file or under PI_REMOTE", async (t) => {
  assert.equal(await section(SessionManager.inMemory("/work")), undefined);
  const dir = mkdtempSync(join(tmpdir(), "phi-memory-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.PI_REMOTE; });
  process.env.PI_REMOTE = "host:/work";
  assert.equal(await section(SessionManager.create("/work", dir)), undefined);
});
