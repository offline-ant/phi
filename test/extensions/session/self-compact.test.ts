import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import {
  fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore,
  type AssistantMessage, type FauxResponseStep, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, initTheme, ModelRuntime,
  SessionManager, SettingsManager,
  type AgentSession, type CreateAgentSessionRuntimeFactory, type ExtensionFactory, type SessionEntry, type Theme,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import selfCompact, { SELF_COMPACT_MESSAGE, SELF_COMPACT_REMINDER, SELF_COMPACT_TOOL, SUMMARY_INSTRUCTIONS } from "../../../extensions/session/self-compact.ts";
import { SELF_COMPACT_HANDOFF_EVENT, type SelfCompactHandoff } from "../../../lib/events.ts";

initTheme("dark");
const PAD = "x".repeat(2_000);
type Step = AssistantMessage | ((signal: AbortSignal | undefined) => Promise<AssistantMessage>);

const compactCall = (note: string, id = "compact-1") =>
  fauxAssistantMessage(fauxToolCall(SELF_COMPACT_TOOL, { note }, { id }), { stopReason: "toolUse" });

function text(context: TranscriptContext): string {
  return JSON.stringify(context.messages);
}

/** Native compaction (history and split-turn prefix) summarizes without tools; working requests always declare some. */
function isSummaryRequest(context: TranscriptContext): boolean {
  return !context.messages.some((message) => message.role === "system" && (message.toolsAdded?.length ?? 0) > 0);
}

/**
 * Real Pi SDK runtime with a registry-registered faux provider; summary and working requests are recorded separately.
 * `session` follows the runtime across session replacement, as in Pi.
 */
async function fixture(t: TestContext, keepRecentTokens = 300, before: ExtensionFactory[] = [], after: ExtensionFactory[] = []) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-self-compact-"));
  const agentDir = path.join(directory, "agent");
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const provider = fauxProvider({ provider: "self-compact-test", tokensPerSecond: 1_000_000 });
  const work: Step[] = [];
  const workRequests: TranscriptContext[] = [];
  const summaryRequests: TranscriptContext[] = [];
  let summary: (signal: AbortSignal | undefined) => Promise<string> = async () => `SUMMARY-${summaryRequests.length}`;
  const dispatch: FauxResponseStep = async (context: TranscriptContext, options: SimpleStreamOptions | undefined) => {
    if (isSummaryRequest(context)) {
      summaryRequests.push(context);
      return fauxAssistantMessage(await summary(options?.signal));
    }
    workRequests.push(context);
    const step = work.shift();
    assert.ok(step, "unexpected working request");
    return typeof step === "function" ? await step(options?.signal) : step;
  };
  provider.setResponses(Array.from({ length: 50 }, () => dispatch));
  const noopCalls: string[] = [];
  const handoffs: SelfCompactHandoff[] = [];
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: path.join(agentDir, "models-store.json"), allowModelNetwork: false,
  });
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens, reserveTokens: 2_000 }, retry: { enabled: false },
  });
  const extensionFactories: ExtensionFactory[] = [(pi) => {
      pi.registerProvider(provider.provider);
      pi.registerTool({
        name: "noop", label: "noop", description: "Test sibling tool.", parameters: Type.Object({}),
        async execute(toolCallId) {
          noopCalls.push(toolCallId);
          return { content: [{ type: "text", text: "noop done" }], details: {} };
        },
      });
      // A codemode-like host whose result ends the run when its nested call asks to.
      pi.registerTool({
        name: "script", label: "script", description: "Test host that calls self_compact.", parameters: Type.Object({ note: Type.String() }),
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
          const outcome = await ctx.executeTool(SELF_COMPACT_TOOL, { note: params.note }, { signal });
          return { content: [{ type: "text", text: "script done" }], details: {}, isError: outcome.isError, terminate: outcome.result.terminate };
        },
      });
      pi.events.on(SELF_COMPACT_HANDOFF_EVENT, (event) => handoffs.push(event as SelfCompactHandoff));
    }, ...before, selfCompact, ...after];
  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd, agentDir, modelRuntime, settingsManager,
      resourceLoaderOptions: {
        noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true, extensionFactories,
      },
    });
    const created = await createAgentSessionFromServices({
      services, sessionManager, sessionStartEvent,
      model: provider.getModel(), thinkingLevel: "off", tools: ["noop", "script", SELF_COMPACT_TOOL],
    });
    assert.deepEqual(created.extensionsResult.errors, []);
    return { ...created, services, diagnostics: services.diagnostics };
  };
  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd: directory, agentDir, sessionManager: SessionManager.create(directory, path.join(directory, "sessions")),
  });
  // Pi's own teardown: abort, session_shutdown, then disposal.
  t.after(() => runtime.dispose());
  const errors: string[] = [];
  const bind = (session: AgentSession) => session.bindExtensions({ mode: "print", onError: (error) => errors.push(error.error) });
  runtime.setRebindSession(bind);
  await bind(runtime.session);
  await modelRuntime.setRuntimeApiKey(provider.provider.id, "fixture-key");
  await modelRuntime.getAvailable();
  t.after(() => assert.deepEqual(errors, []));

  /** Wait until every scripted working response is used and the session has settled with no compaction running. */
  async function settle() {
    for (let attempt = 0; attempt < 400; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (work.length === 0 && runtime.session.isIdle) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (work.length === 0 && runtime.session.isIdle) return;
      }
    }
    assert.fail("session did not settle");
  }
  async function run(prompt: string, steps: Step[]) {
    work.push(...steps);
    await runtime.session.prompt(prompt);
    await settle();
  }
  const branch = (): SessionEntry[] => runtime.session.sessionManager.getBranch();
  const reports = () => branch().flatMap((entry) =>
    entry.type === "custom_message" && entry.customType === SELF_COMPACT_MESSAGE ? [String(entry.content)] : []);
  const compactions = () => branch().filter((entry) => entry.type === "compaction");
  return {
    runtime, get session() { return runtime.session; }, get loader() { return runtime.services.resourceLoader; }, run, settle, work, workRequests, summaryRequests, noopCalls, reports, compactions, handoffs,
    setSummary: (fn: typeof summary) => { summary = fn; },
  };
}

test("the default tool display shows the full handoff note during streaming and after execution", async (t) => {
  let theme: Theme | undefined;
  const f = await fixture(t, 300, [(pi) => {
    pi.on("session_start", (_event, ctx) => { theme = ctx.ui.theme; });
  }]);
  assert.ok(theme);
  const tool = f.loader.getExtensions().extensions
    .flatMap((extension) => [...extension.tools.values()])
    .find(({ definition }) => definition.name === SELF_COMPACT_TOOL)?.definition;
  assert.ok(tool?.renderCall);
  const context: Parameters<typeof tool.renderCall>[2] & { args: { note?: string } } = {
    args: {}, toolCallId: "display-test", invalidate() {}, keyText: () => "", keyHint: () => "", lastComponent: undefined, state: {},
    cwd: process.cwd(), executionStarted: false, argsComplete: false, isPartial: true,
    expanded: false, showImages: false, isError: false, durationMs: undefined, outputPad: 0,
  };
  const note = 'Goal: keep "quotes" and literal \\n.\n\n  Preserve indentation.\n' +
    Array.from({ length: 25 }, (_, i) => `Completed step ${i}.`).join("\n") +
    "\nNext action: continue with 界面 tests.";
  for (const args of [{}, { note: "Goal: keep" }, { note }]) {
    context.args = Object.freeze(args);
    const component: Component = tool.renderCall(context.args, theme, context);
    const lines = component.render(100).map((line) => stripVTControlCharacters(line).trimEnd());
    assert.deepEqual(lines, ["self_compact", "Handoff note:", ...(args.note ?? "").split("\n")]);
    if (context.lastComponent) assert.equal(component, context.lastComponent);
    context.lastComponent = component;
  }
  context.executionStarted = true;
  context.argsComplete = true;
  context.isPartial = false;
  for (const expanded of [false, true]) {
    context.expanded = expanded;
    const component: Component = tool.renderCall(context.args, theme, context);
    for (const width of [20, 80]) {
      const lines = component.render(width);
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
      assert.match(stripVTControlCharacters(lines.join("\n")), /Completed step 24\./);
    }
    component.invalidate();
    assert.ok(component.render(100).map(stripVTControlCharacters).join("\n").includes("Next action: continue with 界面 tests."));
  }
  assert.equal(context.args.note, note, "display leaves the actual handoff unchanged");
});

test("self_compact runs native compaction, keeps recent messages, delivers the note verbatim, and continues once", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.run(`OLD-TASK ${PAD}`, [fauxAssistantMessage("old done")]);
  const note = "  Goal: finish.\nNext action: write result.txt  ";
  await f.run(`RECENT-TASK ${PAD}`, [compactCall(note), fauxAssistantMessage("continued")]);

  assert.equal(f.summaryRequests.length, 1);
  assert.match(text(f.summaryRequests[0]!), /OLD-TASK/);
  assert.doesNotMatch(text(f.summaryRequests[0]!), /RECENT-TASK/);
  assert.equal(f.compactions().length, 1);
  assert.deepEqual(f.reports(), [note]);

  assert.equal(f.workRequests.length, 3, "exactly one continuation request");
  const continuation = f.workRequests[2]!;
  const serialized = text(continuation);
  assert.match(serialized, /SUMMARY-1/);
  assert.match(serialized, /RECENT-TASK/, "recent turn retained");
  assert.doesNotMatch(serialized, /OLD-TASK/);
  const last = continuation.messages.at(-1)!;
  assert.equal(last.role, "user");
  assert.equal(JSON.stringify(last.content).includes(JSON.stringify(note).slice(1, -1)), true, "note delivered verbatim last");
  const leaf = f.session.sessionManager.getLeafEntry();
  assert.ok(leaf?.type === "message" && leaf.message.role === "assistant");
});

test("self_compact called from a script hands off at the script's call when the script's result ends the run", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.run(`OLD-TASK ${PAD}`, [fauxAssistantMessage("old done")]);
  const scriptCall = fauxAssistantMessage(fauxToolCall("script", { note: "nested note" }, { id: "script-1" }), { stopReason: "toolUse" });
  await f.run(`RECENT-TASK ${PAD}`, [scriptCall, fauxAssistantMessage("continued")]);

  assert.equal(f.compactions().length, 1);
  assert.deepEqual(f.reports(), ["nested note"]);
  assert.deepEqual(f.handoffs.map((handoff) => [handoff.state, handoff.toolCallId]), [["pending", "script-1"], ["resumed", "script-1"]]);
  assert.equal(f.workRequests.length, 3, "the script's result ended the run; one continuation follows the note");
});

test("repeated cycles chain the previous summary", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.run(`TURN-1 ${PAD}`, [fauxAssistantMessage("one")]);
  await f.run(`TURN-2 ${PAD}`, [compactCall("note one", "c1"), fauxAssistantMessage("after one")]);
  await f.run(`TURN-3 ${PAD}`, [compactCall("note two", "c2"), fauxAssistantMessage("after two")]);
  assert.equal(f.summaryRequests.length, 2);
  assert.match(text(f.summaryRequests[1]!), /previous-summary[\s\S]*SUMMARY-1/);
  for (const request of f.summaryRequests) {
    assert.ok(text(request).includes(JSON.stringify(SUMMARY_INSTRUCTIONS).slice(1, -1)), "each cycle bounds the rewritten summary");
  }
  assert.equal(f.compactions().length, 2);
  assert.deepEqual(f.reports(), ["note one", "note two"]);
  assert.match(text(f.workRequests.at(-1)!), /SUMMARY-2/);
});

test("mixed batches are rejected without affecting siblings or compacting", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.run(`OLD ${PAD}`, [fauxAssistantMessage("old done")]);
  await f.run(`NEW ${PAD}`, [
    fauxAssistantMessage([fauxToolCall(SELF_COMPACT_TOOL, { note: "n" }, { id: "c" }), fauxToolCall("noop", {}, { id: "n" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("carried on"),
  ]);
  assert.deepEqual(f.noopCalls, ["n"]);
  assert.match(text(f.workRequests.at(-1)!), /must be the only tool call/);
  assert.equal(f.summaryRequests.length, 0);
  assert.equal(f.compactions().length, 0);
  assert.deepEqual(f.reports(), []);
});

test("a blank note is rejected and nothing is compacted", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.run(`OLD ${PAD}`, [fauxAssistantMessage("old done")]);
  await f.run(`NEW ${PAD}`, [compactCall("  \n"), fauxAssistantMessage("carried on")]);
  assert.match(text(f.workRequests.at(-1)!), /must not be blank/);
  assert.equal(f.summaryRequests.length, 0);
  assert.equal(f.compactions().length, 0);
});

test("nothing to compact is reported without continuing", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t, 1_000_000);
  await f.run("small", [compactCall("note")]);
  assert.equal(f.workRequests.length, 1);
  assert.equal(f.compactions().length, 0);
  const reports = f.reports();
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /Self-compaction failed: Nothing to compact/);
});

test("cancelling compaction commits nothing, reports it, and does not continue", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.run(`OLD ${PAD}`, [fauxAssistantMessage("old done")]);
  f.setSummary(async (signal) => {
    assert.ok(signal);
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      setImmediate(() => f.session.abortCompaction());
    });
    return "LATE SUMMARY";
  });
  await f.run(`NEW ${PAD}`, [compactCall("note")]);
  assert.equal(f.summaryRequests.length, 1);
  assert.equal(f.workRequests.length, 2);
  assert.equal(f.compactions().length, 0);
  const reports = f.reports();
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /^Self-compaction failed: /);
});

test("from the threshold one visible reminder is saved per compaction cycle and repeated in place", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  let percent: number | null = null;
  t.mock.method(f.session, "getContextUsage", () => ({ tokens: percent === null ? null : percent * 1_000, contextWindow: 100_000, percent }));
  const reminderText = "Automatic notice from the self_compact extension, not from the user; ignore it if it does not apply. Context usage has grown significantly. If the original user request is nearly complete, finish it without self_compact. If your work needs everything in current context, continue. Otherwise, first update the docs your work affects so they describe the current state, as the project instructions require; then call `self_compact({note})` alone in its batch, or `await tools.self_compact({note})` last in a `code` script alone in its batch. `note` is a string: your handoff note on how to continue.";
  const noopCall = (id: string) => fauxAssistantMessage(fauxToolCall("noop", {}, { id }), { stopReason: "toolUse" });
  const reminders = () => f.session.sessionManager.getBranch().flatMap((entry) =>
    entry.type === "custom_message" && entry.customType === SELF_COMPACT_REMINDER ? [entry] : []);
  const count = (context: TranscriptContext) => text(context).split(reminderText).length - 1;
  const position = (context: TranscriptContext) => context.messages.findIndex((message) => JSON.stringify(message).includes(reminderText));

  await f.run(`old ${PAD}`, [noopCall("n0"), fauxAssistantMessage("ok")]);
  percent = 68.9;
  await f.run(`below ${PAD}`, [noopCall("n1"), fauxAssistantMessage("ok")]);
  percent = 75;
  f.session.setActiveToolsByName(["noop"]);
  await f.run(`disabled ${PAD}`, [noopCall("n2"), fauxAssistantMessage("ok")]);
  f.session.setActiveToolsByName(["noop", "script", SELF_COMPACT_TOOL]);
  assert.deepEqual(reminders(), []);
  assert.match(text(f.workRequests[0]!), /If the original user request is nearly complete, finish it without self_compact./,
    "tool guidance applies before the reminder threshold");

  percent = 69;
  const first = f.workRequests.length;
  await f.run(`compact ${PAD}`, [compactCall("note one"), noopCall("n3"), fauxAssistantMessage("continued")]);
  assert.deepEqual(f.reports(), ["note one"], "the handoff turn gets no reminder, so its result stays the leaf");
  assert.equal(f.compactions().length, 1);
  assert.deepEqual(f.workRequests.slice(first).map(count), [0, 0, 1], "saved after the first turn that ends at the threshold");
  const reminded = f.workRequests.at(-1)!;
  assert.equal(position(reminded), reminded.messages.length - 1);
  assert.match(JSON.stringify(reminded.messages.at(-2)), /noop done/);
  const [reminder] = reminders();
  assert.equal(reminders().length, 1);
  assert.equal(reminder?.content, reminderText);
  assert.equal(reminder?.display, true, "the user sees the reminder");

  await f.run(`later ${PAD}`, [noopCall("n4"), fauxAssistantMessage("ok")]);
  assert.equal(reminders().length, 1, "not added again in the same cycle");
  for (const context of f.workRequests.slice(-2)) {
    assert.equal(count(context), 1);
    assert.equal(position(context), position(reminded), "later requests repeat it in place");
  }

  await f.run(`next ${PAD}`, [compactCall("note two", "c2"), fauxAssistantMessage("continued")]);
  assert.equal(f.compactions().length, 2);
  assert.deepEqual(f.reports(), ["note one", "note two"]);
  const branch = f.session.sessionManager.getBranch();
  const latest = reminders().at(-1);
  assert.equal(reminders().length, 2, "the next compaction cycle is reminded again");
  assert.ok(latest && branch.indexOf(latest) > branch.indexOf(f.compactions()[1]!));
});

test("a session replacement during compaction retires the pending handoff and ignores its late summary", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.run(`Inherited history ${PAD}`, [fauxAssistantMessage("Earlier work")]);
  const outgoing = f.session;
  let replacement: Promise<unknown> | undefined;
  f.setSummary(async (signal) => {
    assert.ok(signal);
    const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    // Pi reload refuses during compaction; a session replacement aborts it before session_shutdown.
    replacement = f.runtime.newSession();
    await aborted;
    return "Summary completed after replacement";
  });
  await f.run(`Remaining task ${PAD}`, [compactCall("Do not deliver after replacement")]);
  assert.ok(replacement);
  await replacement;
  assert.notEqual(f.session, outgoing);
  assert.equal(f.workRequests.length, 2, "no continuation");
  assert.equal(f.handoffs.length, 2, "the handoff is retired exactly once");
  assert.deepEqual(f.handoffs[0], { state: "pending", toolCallId: "compact-1" });
  const retired = f.handoffs[1];
  assert.ok(retired?.state === "failed" && retired.toolCallId === "compact-1");
  assert.match(retired.reason, /^Self-compaction failed: .*the note was not delivered\.$/);
  const outgoingBranch = outgoing.sessionManager.getBranch();
  assert.equal(outgoingBranch.filter((entry) => entry.type === "compaction").length, 0);
  assert.deepEqual(
    outgoingBranch.flatMap((entry) => entry.type === "custom_message" && entry.customType === SELF_COMPACT_MESSAGE ? [String(entry.content)] : []),
    [retired.reason],
    "the failure is reported in the outgoing session, never the note",
  );
  assert.deepEqual(f.reports(), []);
  // The replacement instance still supports normal compaction.
  f.setSummary(async () => "New summary");
  await f.run(`Replacement history ${PAD}`, [fauxAssistantMessage("Replacement work")]);
  await f.run(`New task ${PAD}`, [compactCall("New note", "new"), fauxAssistantMessage("continued")]);
  assert.deepEqual(f.reports(), ["New note"]);
  assert.equal(f.handoffs.at(-1)?.state, "resumed");
});
