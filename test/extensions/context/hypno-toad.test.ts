// Check the model requests and the on-disk conversation through Pi's real agent loop.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, InMemoryCredentialStore, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import context from "../../../extensions/context/index.ts";

initTheme("dark");

async function fixture(t: TestContext, file?: string) {
  const cwd = mkdtempSync(join(tmpdir(), "hypno-toad-"));
  const agentDir = join(cwd, "agent");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, ".hypno");
  if (file !== undefined) writeFileSync(path, file);
  const provider = fauxProvider({ provider: "toad-test", tokensPerSecond: 1_000_000 });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"), allowModelNetwork: false,
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
    noContextFiles: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [context, (pi) => {
      pi.registerProvider(provider.provider);
      pi.registerTool({
        name: "step", label: "step", description: "Test a batch boundary.", parameters: Type.Object({}),
        async execute(id, _params, _signal, _update, ctx) {
          // A nested call that continues must not override its terminating parent.
          if (id === "stop") await ctx.executeTool("step", {});
          return { content: [{ type: "text", text: id }], details: {}, terminate: id === "stop" };
        },
      });
    }],
  });
  await loader.reload();
  const { session, extensionsResult } = await createAgentSession({
    cwd, agentDir, modelRuntime, settingsManager, resourceLoader: loader,
    model: provider.getModel(), thinkingLevel: "off", tools: ["step"],
    sessionManager: SessionManager.create(cwd, join(cwd, "sessions")),
  });
  t.after(() => session.dispose());
  assert.deepEqual(extensionsResult.errors, []);
  const notices: string[] = [];
  const errors: string[] = [];
  const uiContext = { ...session.extensionRunner.createContext().ui, notify: (message: string) => notices.push(message) };
  await session.bindExtensions({ mode: "rpc", uiContext, onError: (error) => errors.push(error.error) });
  await modelRuntime.setRuntimeApiKey(provider.provider.id, "fixture-key");
  await modelRuntime.getAvailable();
  t.after(() => assert.deepEqual(errors, []));
  return { session, provider, notices, path, theme: uiContext.theme };
}

test("one saved, expandable reminder per prompt and continuing batch, with a stable request prefix", async (t) => {
  const phrase = "Keep x < y & test both.";
  const tagged = "<hypno-toad>Keep x &lt; y &amp; test both.</hypno-toad>";
  const { session, provider, notices, path, theme } = await fixture(t, phrase + "\r\n");
  assert.deepEqual(notices, [`hypno-toad: ${phrase}`]);
  writeFileSync(path, "Not until next session");
  const requests: TranscriptContext[] = [];
  const replies = [
    fauxAssistantMessage(["a", "b"].map((id) => fauxToolCall("step", {}, { id })), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
    fauxAssistantMessage(fauxToolCall("step", {}, { id: "stop" }), { stopReason: "toolUse" }),
  ];
  provider.setResponses(replies.map((reply) => (request: TranscriptContext) => {
    requests.push(request);
    return reply;
  }));
  await session.prompt("one");
  await session.prompt("two");
  assert.equal(provider.state.callCount, 3);
  assert.match(getCurrentSystemPrompt(requests[0]!.messages),
    /<hypno-toad>.*Keep x &lt; y &amp; test both\..*tell the user\.\s*<\/hypno-toad>/s);
  for (const [i, request] of requests.entries()) {
    const previous = requests[i - 1]?.messages ?? [];
    assert.deepEqual(request.messages.slice(0, previous.length), previous);
    assert.deepEqual(request.messages.at(-1)?.content, [{ type: "text", text: tagged }]);
  }

  const saved = SessionManager.open(session.sessionManager.getSessionFile()!).buildSessionContext().messages;
  assert.deepEqual(saved.map((message) => message.role), [
    "system", "user", "custom", "assistant", "toolResult", "toolResult", "custom", "assistant",
    "user", "custom", "assistant", "toolResult",
  ]);
  const render = session.extensionRunner.getMessageRenderer("hypno-toad");
  assert.ok(render);
  for (const message of saved) {
    if (message.role !== "custom") continue;
    assert.equal(message.customType, "hypno-toad");
    assert.equal(message.content, tagged);
    assert.equal(message.display, true);
    for (const expanded of [false, true]) {
      const component = render(message, { expanded, outputPad: 1, keyText: () => "", keyHint: () => "" }, theme);
      assert.deepEqual(component?.render(100).map((line) => stripVTControlCharacters(line).trimEnd()),
        [expanded ? `◉ hypno-toad · ${phrase}` : "◉ hypno-toad"]);
    }
  }
});

test("accepts 80 code points, disables on missing or blank files, and warns rather than truncating", async (t) => {
  const phrase = "𐐀".repeat(80);
  const { session, notices, path } = await fixture(t);
  const runner = session.extensionRunner;
  const start = () => runner.emitBeforeAgentStart({ messageType: "user", prompt: "go" }, { cwd: session.sessionManager.getCwd() });
  assert.equal((await start()).messages.length, 0);
  for (const file of [phrase + "\r\n", "   \n", phrase + "x", "x".repeat(81), "two\nlines", "bad\x1b[0m"]) {
    notices.length = 0;
    writeFileSync(path, file);
    await runner.emit({ type: "session_start", reason: "reload" });
    const result = await start();
    if (file === phrase + "\r\n") {
      assert.equal(result.messages[0]?.content, `<hypno-toad>${phrase}</hypno-toad>`);
      continue;
    }
    assert.equal(result.messages.length, 0);
    assert.equal(result.systemPromptOptions.sections["hypno-toad"], undefined);
    if (file.trim()) assert.match(notices[0]!, /disabled/);
    else assert.deepEqual(notices, []);
  }
});
