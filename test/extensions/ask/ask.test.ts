import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { EventEmitter } from "node:events";
import type { ToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import askExtension from "../../../extensions/ask/index.ts";
import { FORK_EVENT, type ForkRequest } from "../../../lib/events.ts";

type AskResult = {
  content: Array<{ text: string }>;
  details: { results: Array<{ id: string; selectedOptions: string[]; customInput?: string }>; cancelled: boolean };
};
type AskExecute = (id: string, params: unknown, signal: AbortSignal | undefined, update: undefined, ctx: unknown) => Promise<AskResult>;
type FormComponent = { render: (width: number) => string[]; handleInput: (data: string) => void; dispose: () => void };
type FormFactory = (tui: unknown, theme: unknown, keys: KeybindingsManager, done: (result: unknown) => void) => FormComponent;

const KEY = { up: "\u001b[A", down: "\u001b[B", right: "\u001b[C", tab: "\t", shiftTab: "\u001b[Z", enter: "\r", escape: "\u001b", delete: "\u001b[3~" };
const THEME = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

type ToolCallEvent = { toolName: string; toolCallId: string; parentToolCallId?: string };

/**
 * The ask tool with an event bus. `execute` first delivers the `tool_call` events Pi sends: one per
 * call in `calls` (outer codemode calls first), then the ask call itself.
 */
function askFixture(t: TestContext, hcTerminal: string | undefined) {
  const previous = process.env.HC_TERMINAL_ID;
  if (hcTerminal === undefined) delete process.env.HC_TERMINAL_ID;
  else process.env.HC_TERMINAL_ID = hcTerminal;
  t.after(() => {
    if (previous === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = previous;
  });
  const bus = new EventEmitter();
  const piEvents = new EventEmitter();
  let execute!: AskExecute;
  askExtension({
    registerTool: (tool: { execute: AskExecute }) => { execute = tool.execute; },
    on: (name: string, handler: (event: unknown) => void) => piEvents.on(name, handler),
    events: { emit: (name: string, data: unknown) => bus.emit(name, data), on: (name: string, handler: (data: unknown) => void) => bus.on(name, handler) },
  } as unknown as ExtensionAPI);
  return {
    bus,
    execute: (id: string, params: unknown, signal: AbortSignal | undefined, update: undefined, ctx: unknown, outer: ToolCallEvent[] = []) => {
      for (const call of outer) piEvents.emit("tool_call", call);
      piEvents.emit("tool_call", { toolName: "ask", toolCallId: id, parentToolCallId: outer.at(-1)?.toolCallId });
      return execute(id, params, signal, update, ctx);
    },
  };
}

/** Opens the TUI form of an ask on a terminal of ROWS rows; returns the component and the ask's result. */
function openForm(fixture: ReturnType<typeof askFixture>, params: unknown, rows = 40, extra: object = {}) {
  let component!: FormComponent;
  let blocked: unknown;
  const result = fixture.execute("form", params, undefined, undefined, {
    hasUI: true, mode: "tui", ...extra, ui: {
      notify: () => undefined,
      custom: (factory: FormFactory, options: { blocked: unknown }) => {
        blocked = options.blocked;
        return new Promise((resolve) => {
          component = factory({ requestRender: () => undefined, terminal: { rows } }, THEME, new KeybindingsManager(TUI_KEYBINDINGS),
            (value) => { component.dispose(); resolve(value); });
        });
      },
    },
  });
  const press = (...keys: string[]) => { for (const key of keys) component.handleInput(key); };
  return { result, press, render: (width = 80) => component.render(width), blocked: () => blocked };
}

const questions = [{ id: "choice", question: "Which option?", options: [{ label: "A" }, { label: "B" }], multi: true }];

/** A session whose last assistant message makes `call`; returns the session and the entry before that message. */
function askedSession(call: Omit<ToolCall, "type">) {
  const session = SessionManager.inMemory("/tmp");
  const before = session.appendMessage({ role: "user", content: "pick", timestamp: Date.now() });
  session.appendMessage({
    role: "assistant", content: [{ type: "toolCall", ...call }],
    api: "openai-responses", provider: "fixture", model: "fake", stopReason: "toolUse", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  return { session, before };
}

test("a discussion fork branches before the ask call while the question and its selections stay open", async (t) => {
  const fixture = askFixture(t, "t1");
  const { session, before } = askedSession({ id: "ask-call", name: "ask", arguments: { questions } });
  const forks: ForkRequest[] = [];
  let started!: () => void;
  const forkStarted = new Promise<void>((resolve) => { started = resolve; });
  fixture.bus.on(FORK_EVENT, (request: ForkRequest) => {
    forks.push(request);
    request.result = Promise.resolve({ terminal: "t9", sessionFile: "/tmp/fork.jsonl" });
  });
  let finished = false;
  const notices: string[] = [];
  const ctx = {
    hasUI: true, mode: "tui", sessionManager: session,
    ui: {
      editor: async (_title: string, prefill: string) => {
        assert.ok(prefill.includes("Which option?"));
        assert.ok(prefill.includes("Current answer: [A]"));
        return "Discuss this choice separately";
      },
      custom: async (factory: FormFactory, options: { blocked: { kind: string; message: string } }) => {
        assert.deepEqual(options.blocked, { kind: "question", message: "Which option?" });
        return new Promise((resolve) => {
          const component = factory({ requestRender: () => undefined, terminal: { rows: 40 } }, THEME, new KeybindingsManager(TUI_KEYBINDINGS), resolve);
          // Toggle A, then open the fork row: A, B, Other, Fork.
          component.handleInput(KEY.enter);
          for (let move = 0; move < 3; move++) component.handleInput(KEY.down);
          component.handleInput(KEY.enter);
          void forkStarted.then(() => new Promise((settled) => setImmediate(settled))).then(() => {
            assert.equal(finished, false, "the ask stays pending after the fork started");
            const lines = component.render(100);
            assert.ok(lines.some((line) => line.includes("[x] A")), "the form keeps its selections");
            component.handleInput(KEY.down);
            component.handleInput(KEY.enter);
            component.dispose();
          });
        });
      },
      notify: (text: string) => {
        notices.push(text);
        if (text.startsWith("Started the fork")) started();
      },
    },
  };
  const result = await fixture.execute("ask-call", { questions }, undefined, undefined, ctx);
  finished = true;
  assert.equal(result.details.cancelled, false);
  assert.deepEqual(result.details.results[0].selectedOptions, ["A"]);
  assert.equal(forks.length, 1);
  assert.equal(forks[0].prompt, "Discuss this choice separately");
  assert.equal(forks[0].branchFromId, before, "the fork ends before the assistant message that asked");
  assert.match(notices.join("\n"), /Started the fork in t9/);
});

test("an ask from a codemode script forks before the codemode call", async (t) => {
  const fixture = askFixture(t, "t1");
  const { session, before } = askedSession({ id: "script-call", name: "codemode", arguments: { code: "await tools.ask({})" } });
  const forks: ForkRequest[] = [];
  fixture.bus.on(FORK_EVENT, (request: ForkRequest) => {
    forks.push(request);
    request.result = Promise.resolve({ terminal: "t9", sessionFile: "/tmp/fork.jsonl" });
  });
  let done!: (value: unknown) => void;
  const ctx = {
    hasUI: true, mode: "tui", sessionManager: session,
    ui: {
      editor: async () => "Discuss",
      custom: (factory: FormFactory) => new Promise((resolve) => {
        done = resolve;
        const component = factory({ requestRender: () => undefined, terminal: { rows: 40 } }, THEME, new KeybindingsManager(TUI_KEYBINDINGS), resolve);
        // A, B, Other, Fork.
        for (let move = 0; move < 3; move++) component.handleInput(KEY.down);
        component.handleInput(KEY.enter);
      }),
      notify: (text: string) => { if (text.startsWith("Started the fork")) done(undefined); },
    },
  };
  await fixture.execute("script-call/1", { questions }, undefined, undefined, ctx, [{ toolName: "codemode", toolCallId: "script-call" }]);
  assert.equal(forks.length, 1);
  assert.equal(forks[0].branchFromId, before, "the fork ends before the assistant message that ran the script");
});

test("the form offers a fork only inside an hc terminal", async (t) => {
  const outside = openForm(askFixture(t, undefined), { questions });
  assert.ok(!outside.render().some((line) => line.includes("Fork")));
  outside.press(KEY.escape);
  assert.equal((await outside.result).details.cancelled, true);

  const inside = openForm(askFixture(t, "t1"), { questions });
  assert.ok(inside.render().some((line) => line.includes("Fork (discuss separately)")));
  inside.press(KEY.escape);
  await inside.result;
});

test("non-TUI sessions are told that ask needs the TUI", async (t) => {
  const fixture = askFixture(t, undefined);
  const result = await fixture.execute("x", { questions }, undefined, undefined, { hasUI: true, mode: "rpc", ui: {} });
  assert.equal(result.details.cancelled, true);
  assert.match(result.content[0].text, /requires Pi's interactive TUI/);
});

test("TUI form stacks every question, scrolls to the focus, edits, clears, and submits unanswered questions", async (t) => {
  const fixture = askFixture(t, undefined);
  const many = Array.from({ length: 6 }, (_entry, index) => ({
    id: `q${index + 1}`, question: `Question number ${index + 1}?`, options: [{ label: "Yes" }, { label: "No", description: "decline" }],
  }));
  const form = openForm(fixture, { questions: many }, 20);
  assert.deepEqual(form.blocked(), { kind: "question", message: "Answer 6 questions" });
  let lines = form.render();
  assert.ok(lines.length <= 14, `the form fits the viewport: ${lines.length} lines`);
  assert.ok(lines.some((line) => line.includes("(1/6) Question number 1?")));
  assert.ok(lines.some((line) => line.includes("lines 1–")), "the form reports its scroll position");

  // Answering a single-choice question moves on to the next one.
  form.press(KEY.enter);
  lines = form.render();
  assert.ok(lines.some((line) => line.includes("→ ( ) Yes")) && lines.some((line) => line.includes("(2/6) Question number 2?")));

  // Tab jumps to the last question, which scrolls into view with its heading.
  form.press(KEY.tab, KEY.tab, KEY.tab, KEY.tab);
  lines = form.render();
  assert.ok(lines.some((line) => line.includes("(6/6) Question number 6?")));
  assert.ok(!lines.some((line) => line.includes("(1/6)")), "earlier questions scrolled away");

  // Edit "No" as typed text in the embedded editor.
  form.press(KEY.down, KEY.right);
  lines = form.render();
  assert.ok(lines.some((line) => line.includes("save")));
  for (const character of " thanks") form.press(character);
  form.press(KEY.enter);
  lines = form.render();
  assert.ok(lines.some((line) => line.includes("Answer: No thanks")));
  assert.ok(lines.some((line) => line.includes("→ Submit answers (2/6 answered)")), "the last answer moves to Submit");

  // Clear the first answer from the first question, then submit with unanswered questions.
  form.press(KEY.tab, KEY.delete, KEY.shiftTab, KEY.enter);
  const result = await form.result;
  assert.equal(result.details.cancelled, false);
  assert.deepEqual(result.details.results.map((entry) => entry.customInput ?? entry.selectedOptions[0] ?? null), [null, null, null, null, null, "No thanks"]);
  assert.match(result.content[0].text, /^User answers:\nq1: \(unanswered\)\n/);
});

test("TUI form toggles multi-choice answers, submits a lone single choice, and cancels with escape", async (t) => {
  const fixture = askFixture(t, undefined);
  const multi = openForm(fixture, { questions: [questions[0], { id: "lone", question: "Pick", options: [{ label: "X" }] }] });
  multi.press(KEY.enter, KEY.down, KEY.enter, KEY.up, KEY.enter);
  assert.ok(multi.render().some((line) => line.includes("Answer: [B]")));
  multi.press(KEY.escape);
  assert.equal((await multi.result).details.cancelled, true);

  const lone = openForm(fixture, { questions: [{ ...questions[0], multi: false }] });
  lone.press(KEY.down, KEY.enter);
  const result = await lone.result;
  assert.deepEqual(result.details.results[0].selectedOptions, ["B"]);
});
