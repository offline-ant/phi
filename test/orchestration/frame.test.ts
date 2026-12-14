import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { ERROR_CLAIM_EVENT, ERROR_CONTINUE_EVENT } from "../../lib/events.ts";
import workerFrame from "../../extensions/orchestration/frame.ts";
import { artifact, RETROSPECTIVE_PROMPT, workerPrompt, type WorkerRequest } from "../../extensions/orchestration/protocol.ts";
import { fakeContext, fakePi, tempDir, withEnv } from "./fakes.ts";

const reply = (text: string, stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text }], stopReason });

async function startedWorker(background: ReadonlyMap<string, unknown> = new Map()) {
  const dir = tempDir("phi-worker-");
  const prompt = workerPrompt("Task:\n\ncheck it");
  const request: WorkerRequest = { id: "r1", prompt, tools: ["bash", "read", "do", "missing"], model: { provider: "fx", id: "two" }, thinkingLevel: "low" };
  fs.writeFileSync(artifact(dir, "request.json"), JSON.stringify(request));
  const pi = fakePi();
  const ctx = fakeContext({ cwd: dir });
  await withEnv({ PHI_WORKER: dir }, async () => workerFrame(pi.api, background));
  await pi.emit("session_start", {}, ctx);
  const [input] = await pi.emit("input", { text: prompt, source: "interactive" }, ctx);
  assert.deepEqual(input, { action: "continue" });
  return { dir, pi, ctx, request };
}

const result = (dir: string) => JSON.parse(fs.readFileSync(artifact(dir, "result.json"), "utf8"));

test("a worker applies its request at the first prompt, then saves result and retrospective", async () => {
  const { dir, pi, ctx } = await startedWorker();
  assert.deepEqual(pi.state.active, ["bash", "read", "do"], "the parent's tool order, without unknown tools");
  assert.equal((pi.state.model as { id: string }).id, "two");
  assert.equal(pi.state.thinking, "low");
  assert.equal(JSON.parse(fs.readFileSync(artifact(dir, "status.json"), "utf8")).state, "running");

  const [blocked] = await pi.emit("tool_call", { toolName: "do", toolCallId: "c1" }, ctx);
  assert.match((blocked as { reason: string }).reason, /Do not simply forward/);
  await pi.emit("input", { text: "Use staging.", source: "interactive" }, ctx);
  await pi.emit("message_end", { message: reply("found it") }, ctx);
  await pi.emit("agent_end", { messages: [reply("found it")] }, ctx);
  assert.deepEqual(pi.state.sentUserMessages.map((message) => message.text), [RETROSPECTIVE_PROMPT]);
  assert.equal(fs.readFileSync(artifact(dir, "result.md"), "utf8"), "found it");
  assert.equal(fs.existsSync(artifact(dir, "result.json")), false, "no final result before the retrospective");

  const claim = { claimed: false };
  pi.api.events.emit(ERROR_CLAIM_EVENT, claim);
  assert.equal(claim.claimed, true, "a failed retrospective must not ask the user");
  await pi.emit("agent_end", { messages: [reply("everything was ok")] }, ctx);
  assert.deepEqual(result(dir), { id: "r1", result: "found it", retrospective: "everything was ok", guidance: [{ position: 0, text: "Use staging." }], modelMessages: 1, timestamp: result(dir).timestamp });
  assert.equal(ctx.shutdownCalls, 1);
  assert.equal(JSON.parse(fs.readFileSync(artifact(dir, "status.json"), "utf8")).state, "closed");
});

test("a failed run waits for a human, who can continue or return", async () => {
  const { dir, pi, ctx } = await startedWorker();
  await pi.emit("message_end", { message: reply("halfway") }, ctx);
  await pi.emit("agent_end", { messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "quota exceeded" }] }, ctx);
  await pi.emit("agent_settled", {}, ctx);
  const status = JSON.parse(fs.readFileSync(artifact(dir, "status.json"), "utf8"));
  assert.equal(status.state, "waiting");
  assert.match(status.waitingReason, /quota exceeded/);
  assert.equal(fs.existsSync(artifact(dir, "result.json")), false);

  pi.api.events.emit(ERROR_CONTINUE_EVENT, { text: "Continue." });
  await pi.emit("agent_start", {}, ctx);
  assert.equal(JSON.parse(fs.readFileSync(artifact(dir, "status.json"), "utf8")).state, "running");
  await pi.state.commands.get("worker-return").handler("", ctx);
  assert.equal(result(dir).result, "halfway", "the latest reply of this request");
  assert.deepEqual(result(dir).guidance.map((item: { text: string }) => item.text), ["Continue.", "Handed back early with /worker-return; the worker did not finish on its own."]);
});

test("a reply while the worker's background workers run is not its result", async () => {
  const background = new Map([["do-b", {}]]);
  const { dir, pi, ctx } = await startedWorker(background);
  await pi.emit("agent_end", { messages: [reply("waiting for do-b")] }, ctx);
  assert.equal(fs.existsSync(artifact(dir, "result.md")), false);
  assert.deepEqual(pi.state.sentUserMessages, []);
  background.clear();
  await pi.emit("agent_end", { messages: [reply("done with b")] }, ctx);
  assert.equal(fs.readFileSync(artifact(dir, "result.md"), "utf8"), "done with b");
});

test("without PHI_WORKER the frame does nothing", async () => {
  const pi = fakePi();
  await withEnv({ PHI_WORKER: undefined }, async () => workerFrame(pi.api));
  assert.equal(pi.state.commands.size, 0);
});
