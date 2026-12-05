import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { TOOL_CONTROL_ENTRY, TOOL_SELECTION_ENTRY } from "../../lib/events.ts";
import { INTERFACE_ENTRY, recordedInterface } from "../../lib/interface.ts";
import { parseForkArgs, forkNameBase } from "../../extensions/orchestration/fork.ts";
import { parseLadder, resolveModel, modelCliArgs } from "../../extensions/orchestration/models.ts";
import { defaultSessionDir, forkEntries, lastAssistantText, lastSettledEntryId, preCallLeafId, prepareSession, workerEntries, WORKER_SESSION_ENTRY } from "../../extensions/orchestration/session.ts";
import { workerTitle } from "../../extensions/orchestration/title.ts";
import { MODEL, fakeContext, tempDir } from "./fakes.ts";

const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });
const assistant = (content: any[], stopReason = "stop") => ({ role: "assistant" as const, content, stopReason, api: "x", provider: "fx", model: "one", usage: {} as any, timestamp: 1 }) as any;

function conversation() {
  const session = SessionManager.inMemory("/work");
  session.appendMessage(user("first"));
  const answer = session.appendMessage(assistant([{ type: "text", text: "answer" }]));
  session.appendMessage(user("second"));
  const call = session.appendMessage(assistant([{ type: "toolCall", id: "call-1", name: "do", arguments: { task: "x" } }], "toolUse"));
  return { session, answer, call };
}

test("an inheriting worker forks before the assistant message that called it", () => {
  const { session, call } = conversation();
  const leaf = preCallLeafId(session.getBranch(), "do", "call-1");
  assert.equal(leaf, session.getEntry(call)!.parentId);
  assert.throws(() => preCallLeafId(session.getBranch(), "do", "other"), /refusing to fork/);
});

test("a fork of a running session ends at its latest finished entry", () => {
  const { session, answer } = conversation();
  assert.equal(lastSettledEntryId(session.getBranch()), answer, "a call without its result is not finished");
  session.appendMessage({ role: "toolResult", toolCallId: "call-1", toolName: "do", content: [], isError: false, timestamp: 1 } as any);
  assert.equal(lastSettledEntryId(session.getBranch()), session.getLeafId());
});

test("prepared sessions copy the branch, add their entries and use Pi's file naming", () => {
  const { session } = conversation();
  const dir = tempDir();
  const leafId = session.getBranch()[1].id;
  const prepared = prepareSession({
    cwd: "/work", sessionDir: dir, parentSession: "/parent.jsonl", entries: session.getEntries(), leafId,
    extra: (child) => workerEntries(child, { tool: "do" }, "☀️ diff", "full"),
  });
  assert.ok(prepared.sessionFile.startsWith(`${dir}/`) && prepared.sessionFile.endsWith(".jsonl"));
  const lines = prepared.text.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines[0].type, "session");
  assert.equal(lines[0].parentSession, "/parent.jsonl");
  assert.equal(lines[0].id, prepared.sessionId);
  const opened = SessionManager.inMemory("/work", undefined, lines);
  const branch = opened.getBranch();
  assert.deepEqual(branch.filter((entry) => entry.type === "message").map((entry: any) => entry.message.role), ["user", "assistant"]);
  assert.deepEqual(branch.filter((entry) => entry.type === "custom").map((entry: any) => entry.customType), [WORKER_SESSION_ENTRY, TOOL_CONTROL_ENTRY, INTERFACE_ENTRY]);
  assert.equal(recordedInterface(branch), "full", "the worker runs its parent's interface");
  assert.equal(opened.getSessionName(), "☀️ diff");

  const fork = prepareSession({ cwd: "/work", sessionDir: dir, extra: (child) => forkEntries(child, { name: "f" }, ["read", "bash"]) });
  const forkLines = fork.text.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(forkLines.slice(1).map((entry) => entry.data), [{ name: "f" }, { owner: null }, { enabledTools: ["read", "bash"] }]);
  assert.equal(forkLines[3].customType, TOOL_SELECTION_ENTRY);
});

test("Pi's default session directory naming and the last assistant text of a JSONL tail", () => {
  assert.equal(defaultSessionDir("/home/a/x", "/agent"), "/agent/sessions/--home-a-x--");
  const tail = ['{"partial', JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done here" }] } }),
    JSON.stringify({ type: "message", message: { role: "user", content: "next" } })].join("\n");
  assert.equal(lastAssistantText(tail), "done here");
  assert.equal(lastAssistantText(JSON.stringify({ type: "message", message: { role: "assistant", content: [], errorMessage: "quota" } })), "quota");
});

test("fork arguments, names, model ladders and titles", () => {
  assert.deepEqual(parseForkArgs(`side "my dir" -- look at -this`), { name: "side", folder: "my dir", prompt: "look at -this" });
  assert.deepEqual(parseForkArgs(""), {});
  assert.throws(() => parseForkArgs("Bad"), /Panel names/);
  assert.throws(() => parseForkArgs("a b c"), /Usage/);
  assert.equal(forkNameBase("My Session: phase 2", "/x"), "my-session-phase-2");
  assert.equal(forkNameBase(undefined, "/home/x/2-proj"), "proj");

  const ladder = parseLadder(-1, ["fx/small", "fx/one"]);
  const ctx = fakeContext({ cwd: "/" });
  assert.equal(resolveModel(ctx, ladder, -1).id, "one", "an unavailable rank falls through to stronger models");
  assert.throws(() => resolveModel(ctx, ladder, 1), /from -1 to 0/);
  assert.equal(resolveModel(ctx, null).id, MODEL.id);
  assert.throws(() => parseLadder(0, ["fx/one", "fx/one"]), /distinct/);
  assert.throws(() => modelCliArgs({ provider: "a", id: "a/b" }, "off"), /ambiguously/);

  assert.equal(workerTitle("Review the patch in src/x/main.ts for leaks."), "☀️ patch in main.ts for leaks");
  assert.equal(workerTitle("Build and verify `phi`."), "🔨⚖️ phi");
});
