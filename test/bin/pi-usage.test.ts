import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { claudeWindows, codexWindows, fetchUsage, usage, windowName } from "../../bin/pi-usage.ts";

const NOW = 1_795_000_000;

function home(t: TestContext, files: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), JSON.stringify(data));
  }
  return dir;
}

const claudeAnswer = {
  five_hour: null,
  seven_day: { utilization: 87, resets_at: "2026-11-30T20:00:00+00:00" },
  limits: [
    { kind: "weekly_all", percent: 87, resets_at: "2026-11-30T20:00:00+00:00" },
    { kind: "weekly_scoped", percent: 32, resets_at: "2026-11-30T20:00:00+00:00", scope: { model: { display_name: "Fable" } } },
  ],
};
const codexAnswer = {
  rate_limit: { primary_window: { used_percent: 27, limit_window_seconds: 604800, reset_at: 1796370640 }, secondary_window: null },
};

/** A fetch that answers by URL and records the tokens it saw. */
type Answer = { status: number; body?: unknown };
function fakeFetch(answers: Record<string, (auth: string) => Answer>, seen: string[] = []): typeof fetch {
  return (async (url: string, { headers }: { headers: Record<string, string> }) => {
    seen.push(headers.Authorization);
    const answer = answers[url]?.(headers.Authorization) ?? { status: 404 };
    return { status: answer.status, ok: answer.status === 200, json: async () => answer.body };
  }) as unknown as typeof fetch;
}

test("Claude windows: five hours, the week, then model-scoped weekly limits", () => {
  const reset = Date.parse("2026-11-30T20:00:00+00:00") / 1000;
  assert.deepEqual(claudeWindows(claudeAnswer), [
    { name: "wk", usedPercent: 87, resetsAt: reset },
    { name: "Fable", usedPercent: 32, resetsAt: reset },
  ]);
  assert.deepEqual(claudeWindows({ five_hour: { utilization: 12.5, resets_at: null } }),
    [{ name: "5h", usedPercent: 12.5, resetsAt: null }]);
  assert.throws(() => claudeWindows({ five_hour: null, seven_day: null }), /no usage windows/);
});

test("Codex windows are named by their length", () => {
  assert.deepEqual(codexWindows(codexAnswer), [{ name: "wk", usedPercent: 27, resetsAt: 1796370640 }]);
  assert.equal(windowName(18_000), "5h");
  assert.equal(windowName(3 * 86_400), "3d");
  assert.throws(() => codexWindows({ rate_limit: {} }), /no usage windows/);
});

test("a refused login falls back to the next one; an expired one is not sent", async (t) => {
  const dir = home(t, {
    ".claude/.credentials.json": { claudeAiOauth: { accessToken: "cc-old", expiresAt: (NOW - 10) * 1000 } },
    ".pi/agent/auth.json": {
      anthropic: { type: "oauth", access: "pi-claude", expires: (NOW + 3600) * 1000 },
      "openai-codex": { access: "pi-codex", accountId: "acct", expires: (NOW + 3600) * 1000 },
    },
    ".codex/auth.json": { tokens: { access_token: "codex", account_id: "acct" } },
  });
  const seen: string[] = [];
  const result = await fetchUsage({
    env: {}, home: dir, now: NOW,
    fetchImpl: fakeFetch({
      "https://api.anthropic.com/api/oauth/usage": () => ({ status: 200, body: claudeAnswer }),
      "https://chatgpt.com/backend-api/wham/usage": (auth) => auth === "Bearer codex"
        ? { status: 200, body: codexAnswer } : { status: 401 },
    }, seen),
  });
  assert.equal(result.fetchedAt, NOW);
  assert.deepEqual(result.accounts.map((a) => [a.label, a.windows.length, a.error]),
    [["claude", 2, undefined], ["codex", 1, undefined]]);
  assert.ok(!seen.includes("Bearer cc-old"));
  assert.ok(seen.includes("Bearer pi-codex") && seen.includes("Bearer codex"));
});

test("accounts without a working login carry an error and no windows", async (t) => {
  const dir = home(t, { ".codex/auth.json": { tokens: { access_token: "codex" } } });
  const result = await fetchUsage({
    env: {}, home: dir, now: NOW,
    fetchImpl: fakeFetch({ "https://chatgpt.com/backend-api/wham/usage": () => ({ status: 500 }) }),
  });
  assert.deepEqual(result.accounts, [
    { label: "claude", windows: [], error: "not logged in" },
    { label: "codex", windows: [], error: "Codex: HTTP 500" },
  ]);
});

test("a result younger than max-age is reused from the cache", async (t) => {
  const dir = home(t, { ".codex/auth.json": { tokens: { access_token: "codex" } } });
  let calls = 0;
  const fetchImpl = (async () => { calls++; return { status: 200, ok: true, json: async () => codexAnswer }; }) as unknown as typeof fetch;
  const env = { XDG_CACHE_HOME: path.join(dir, "cache") };
  const first = await usage({ env, home: dir, now: NOW, fetchImpl });
  assert.deepEqual(await usage({ env, home: dir, now: NOW + 59, fetchImpl }), first);
  assert.equal(calls, 1);
  await usage({ env, home: dir, now: NOW + 60, fetchImpl });
  await usage({ env, home: dir, now: NOW + 61, fetchImpl, maxAge: 0 });
  assert.equal(calls, 3);
});

test("each pi-claude-agent account is its own Claude account, by its own login", async (t) => {
  const dir = home(t, {
    ".claude/.credentials.json": { claudeAiOauth: { accessToken: "original", expiresAt: (NOW + 3600) * 1000 } },
    "second/.credentials.json": { claudeAiOauth: { accessToken: "second", expiresAt: (NOW - 10) * 1000 } },
    ".pi/agent/auth.json": { anthropic: { type: "oauth", access: "pi-claude", expires: (NOW + 3600) * 1000 } },
  });
  fs.mkdirSync(path.join(dir, ".pi/agent/claude-agent"));
  fs.writeFileSync(path.join(dir, ".pi/agent/claude-agent/accounts.json"), JSON.stringify({ accounts: [
    { id: "original", configDir: null }, { id: "second", configDir: path.join(dir, "second") }] }));
  const seen: string[] = [];
  const result = await fetchUsage({ env: {}, home: dir, now: NOW, fetchImpl: fakeFetch({
    "https://api.anthropic.com/api/oauth/usage": () => ({ status: 200, body: claudeAnswer }) }, seen) });
  assert.deepEqual(result.accounts.map((a) => [a.label, a.windows.length, a.error]), [
    ["claude original", 2, undefined], ["claude second", 0, "Claude Code: login expired"], ["codex", 0, "not logged in"]]);
  assert.deepEqual(seen, ["Bearer original"]);
});
