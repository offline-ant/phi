import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import {
  fauxAssistantMessage, fauxProvider, fauxToolCall, getSystemMessageText, InMemoryCredentialStore,
  type AssistantMessage, type Tool, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices, createAgentSessionServices, createCodemodeExtension, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import interfaceArea, { PREAMBLE } from "../../../extensions/interface/index.ts";
import safety from "../../../extensions/safety/index.ts";
import { recordedInterface } from "../../../lib/interface.ts";
import { isolateHeavyLock } from "../../heavy.ts";

const SELECTION = ["read", "bash", "edit", "write", "do", "finish", "dev-search", "codemode"];
const finish = (code: string, id: string) => fauxAssistantMessage(fauxToolCall("code", { code }, { id }), { stopReason: "toolUse" });

/**
 * A Pi SDK session with the interface area, Pi's built-in codemode, a faux model and stand-ins for
 * phi's tools. Like phi's `/tools`, a later extension applies a saved selection without `code` on input.
 */
async function fixture(t: TestContext, steps: AssistantMessage[], options: { flag?: string; sessionFile?: string; selection?: string[] } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "phi-interface-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const agentDir = path.join(directory, "agent");
  const provider = fauxProvider({ provider: "interface-test", tokensPerSecond: 1_000_000 });
  const requests: TranscriptContext[] = [];
  provider.setResponses(steps.map((step) => (context: TranscriptContext) => {
    requests.push(structuredClone(context));
    return step;
  }));
  const tools: ExtensionFactory = (pi) => {
    pi.registerProvider(provider.provider);
    pi.registerTool({
      name: "do", label: "do", description: "Run part of this task in a worker.",
      promptGuidelines: ["DO-GUIDELINE"], parameters: Type.Object({ task: Type.String() }),
      async execute() { return { content: [{ type: "text", text: "done" }], details: {} }; },
    });
    pi.registerTool({
      name: "finish", label: "finish", description: "Ends the run.", parameters: Type.Object({}),
      async execute() { return { content: [{ type: "text", text: "ending" }], details: {}, terminate: true }; },
    });
    pi.registerTool({
      name: "dev-search", label: "dev-search", description: "Search, as an MCP tool with a hyphen.", parameters: Type.Object({}),
      async execute() { return { content: [{ type: "text", text: "started" }], details: {} }; },
    });
    pi.on("input", () => { pi.setActiveTools(options.selection ?? SELECTION); });
  };
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: path.join(agentDir, "models-store.json"), allowModelNetwork: false,
  });
  const services = await createAgentSessionServices({
    cwd: directory, agentDir, modelRuntime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    extensionFlagValues: new Map(options.flag === undefined ? [] : [["interface", options.flag]]),
    resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
      extensionFactories: [tools, safety, createCodemodeExtension(), interfaceArea],
    },
  });
  const sessionManager = options.sessionFile
    ? SessionManager.open(options.sessionFile, path.join(directory, "sessions"))
    : SessionManager.create(directory, path.join(directory, "sessions"));
  const { session, extensionsResult } = await createAgentSessionFromServices({
    // The SDK's tools option is also an allowlist; the CLI without --tools has none.
    services, sessionManager, model: provider.getModel(), thinkingLevel: "off", tools: [...SELECTION, "code"],
  });
  assert.deepEqual(extensionsResult.errors, []);
  t.after(() => session.dispose());
  const errors: string[] = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error.error) });
  t.after(() => assert.deepEqual(errors, []));
  await modelRuntime.setRuntimeApiKey(provider.provider.id, "fixture-key");
  return { session, requests };
}

/** The tools a request declares to the model: system messages add and remove them in order. */
function declared(context: TranscriptContext): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  for (const message of context.messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
  }
  return tools;
}

const systemText = (context: TranscriptContext) =>
  context.messages.filter((message) => message.role === "system").map(getSystemMessageText).join("\n");

test("a new session is minimal: bash and code, the short preamble, and descriptions without guidelines", async (t) => {
  const { session, requests } = await fixture(t, [
    fauxAssistantMessage(fauxToolCall("code", { code: 'return await describeTool("do");' }, { id: "call-1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("finished"),
  ]);
  await session.prompt("describe do");

  assert.equal(recordedInterface(session.sessionManager.getBranch()), "minimal");
  const [first, second] = requests;
  const tools = declared(first!);
  assert.deepEqual([...tools.keys()].sort(), ["bash", "code"], "Pi's codemode stays loaded but inactive");
  const system = systemText(first!);
  assert.ok(system.startsWith(PREAMBLE), system);
  assert.doesNotMatch(system, /<rules>|DO-GUIDELINE/);
  assert.match(tools.get("bash")!.description, /heavy: true.*30 seconds/);
  const code = tools.get("code")!;
  assert.match(code.description, /Tools: .*\bdo\b/);
  assert.match(code.description, /\bdev_search\b/, "tools are listed by their script names");
  assert.match(code.description, /Return objects: [^.]*\bbash\b/, "an output schema of type object is named");
  assert.doesNotMatch(code.description, /Return objects:[^.]*\bdo\b/, "a tool without an output schema resolves to text");
  assert.doesNotMatch(code.description, /codemode,|Nested tools:/);

  const result = JSON.stringify(second!.messages.find((message) => message.role === "toolResult"));
  assert.match(result, /Run part of this task in a worker/);
  assert.doesNotMatch(result, /DO-GUIDELINE/);
});

test("a session without bash gets no heavy lock instructions", async (t) => {
  const { session, requests } = await fixture(t, [fauxAssistantMessage("hi")], { flag: "full", selection: ["read", "codemode"] });
  await session.prompt("hi");
  assert.ok(!declared(requests[0]!).has("bash"));
  assert.doesNotMatch(systemText(requests[0]!), /heavy: true|One heavy command/);
});

test("a nested call that ends the run ends it after the script, unless the script fails", async (t) => {
  const ended = await fixture(t, [finish('await tools.finish({}); return "after";', "call-1")]);
  await ended.session.prompt("finish");
  assert.equal(ended.requests.length, 1, "no request follows the script");

  const failed = await fixture(t, [finish('await tools.finish({}); throw new Error("broken");', "call-2"), fauxAssistantMessage("saw the failure")]);
  await failed.session.prompt("finish");
  assert.equal(failed.requests.length, 2, "the model sees the failed script");
});

test("--interface full records full; a resume without the flag keeps it", async (t) => {
  const full = await fixture(t, [fauxAssistantMessage("hello")], { flag: "full" });
  await full.session.prompt("hi");
  const tools = declared(full.requests[0]!);
  assert.ok(tools.has("codemode") && tools.has("read") && !tools.has("code"), [...tools.keys()].join(","));
  assert.doesNotMatch(systemText(full.requests[0]!), /You have two tools/);
  assert.match(tools.get("bash")!.description, /heavy: true.*30 seconds/);
  const file = full.session.sessionManager.getSessionFile()!;

  const resumed = await fixture(t, [fauxAssistantMessage("again")], { sessionFile: file });
  await resumed.session.prompt("again");
  assert.equal(recordedInterface(resumed.session.sessionManager.getBranch()), "full");
  assert.ok(!declared(resumed.requests[0]!).has("code"));
});

for (const [mode, name] of [["minimal", "code"], ["full", "codemode"]] as const) {
  test(`${name} reports nested bash lint warnings even when the script returns only stdout`, async (t) => {
    const { flock, lock } = isolateHeavyLock(t);
    const command = (file: string) => `'${flock}' -n '${lock}' true && exit 99; printf '%s\\n' 'String::from_utf8_lossy(bytes);' > ${file}; printf raw`;
    const script = `const results = await Promise.all([
      tools.bash({command: ${JSON.stringify(command("first.rs"))}, heavy: true}),
      tools.bash({command: ${JSON.stringify(command("second.rs"))}, heavy: true})
    ]);
    for (const r of results) {
      if (r.output !== "raw" || r.lintWarnings?.length !== 1) throw new Error("wrong bash result");
    }
    return results.map(r => r.output).join(" ");`;
    const { session, requests } = await fixture(t, [
      fauxAssistantMessage(fauxToolCall(name, { code: script }, { id: "lint-call" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("saw the warnings"),
    ], { flag: mode });
    await session.prompt("write files");
    const result = requests[1]!.messages.find((message) => message.role === "toolResult");
    assert.ok(result?.role === "toolResult");
    assert.equal(result.isError, false);
    const output = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    assert.match(output, /raw raw/);
    assert.match(output, /AUTOMATED TOOL WARNING/);
    assert.match(output, /rust-style-checker.*first\.rs/);
    assert.match(output, /rust-style-checker.*second\.rs/);
  });
}
