// pi-usage: subscription usage of the Claude and Codex logins on this machine, as the one JSON
// object the Herdr app's usage chip (herdr-app/mods/phi-tabs) reads:
//
//   {"fetchedAt": 1795110000,
//    "accounts": [{"label": "claude", "windows": [{"name": "wk", "usedPercent": 87, "resetsAt": 1795199999}]},
//                 {"label": "codex", "windows": [], "error": "login expired"}]}
//
// Claude: each account of pi-claude-agent's `<agentDir>/claude-agent/accounts.json` in order
// (labels `claude <id>`, or `claude` for a single account; `configDir: null` is ~/.claude), else
// Claude Code's default login, then Pi's `anthropic` OAuth login. Codex: Pi's `openai-codex`
// login, then Codex's own. It only reads stored logins and never refreshes or rewrites one: a
// rotated refresh token would log the owning program out. Both usage endpoints are
// undocumented; an unexpected answer becomes that account's error. A result younger than
// --max-age seconds (default 60) is reused from the cache, so several readers cost one request.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLAUDE_URL = "https://api.anthropic.com/api/oauth/usage";
const CODEX_URL = "https://chatgpt.com/backend-api/wham/usage";
const TIMEOUT_MS = 15_000;

export interface UsageWindow { name: string; usedPercent: number; resetsAt: number | null }
export interface UsageAccount { label: string; windows: UsageWindow[]; error?: string }
export interface Usage { fetchedAt: number; accounts: UsageAccount[] }
interface Login { source: string; token: string; accountId?: string; expires?: number }
// Other programs' files and answers: checked field by field where read.
type Json = any;
type Fetch = typeof fetch;

/** Unix seconds of an ISO time or a number of seconds, or null. */
function seconds(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : Math.round(ms / 1000);
}

function percent(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A window length in seconds as a short name: 5h, wk, 3d, 12h. */
export function windowName(length: number): string {
  if (length === 604_800) return "wk";
  if (length % 86_400 === 0) return `${length / 86_400}d`;
  if (length % 3_600 === 0) return `${length / 3_600}h`;
  return `${Math.round(length / 60)}m`;
}

/** The windows of an Anthropic OAuth usage answer: 5h, wk, then each model-scoped weekly limit. */
export function claudeWindows(data: Json): UsageWindow[] {
  const windows: UsageWindow[] = [];
  const add = (name: string, used: unknown, reset: unknown) => {
    const usedPercent = percent(used);
    if (usedPercent !== null && !windows.some((w) => w.name === name)) windows.push({ name, usedPercent, resetsAt: seconds(reset) });
  };
  if (data?.five_hour) add("5h", data.five_hour.utilization, data.five_hour.resets_at);
  if (data?.seven_day) add("wk", data.seven_day.utilization, data.seven_day.resets_at);
  for (const limit of Array.isArray(data?.limits) ? data.limits : []) {
    const model = limit?.scope?.model?.display_name;
    if (limit?.kind === "weekly_scoped" && typeof model === "string") add(model, limit.percent, limit.resets_at);
  }
  for (const [key, name] of [["seven_day_opus", "Opus"], ["seven_day_sonnet", "Sonnet"]]) {
    if (data?.[key]) add(name, data[key].utilization, data[key].resets_at);
  }
  if (!windows.length) throw new Error("no usage windows in the answer");
  return windows;
}

/** The windows of a ChatGPT (Codex) usage answer: the primary and secondary rate-limit windows. */
export function codexWindows(data: Json): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const window of [data?.rate_limit?.primary_window, data?.rate_limit?.secondary_window]) {
    const usedPercent = percent(window?.used_percent);
    if (usedPercent === null) continue;
    const length = window.limit_window_seconds;
    windows.push({
      name: typeof length === "number" && length > 0 ? windowName(length) : `w${windows.length + 1}`,
      usedPercent,
      resetsAt: seconds(window.reset_at),
    });
  }
  if (!windows.length) throw new Error("no usage windows in the answer");
  return windows;
}

function readJson(file: string): Json {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function keep(list: Array<Omit<Login, "token"> & { token?: unknown }>): Login[] {
  return list.filter((login): login is Login => typeof login.token === "string" && login.token !== "");
}

/** Claude accounts and the Codex account, each with its stored logins in the order they are tried. */
export function logins(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): { claude: Array<{ label: string; logins: Login[] }>; codex: Login[] } {
  const piDir = env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent");
  const codexDir = env.CODEX_HOME || path.join(home, ".codex");
  const pi = readJson(path.join(piDir, "auth.json"));
  const codex = readJson(path.join(codexDir, "auth.json"))?.tokens;
  const claudeCode = (dir: string) => {
    const oauth = readJson(path.join(dir, ".credentials.json"))?.claudeAiOauth;
    return { source: "Claude Code", token: oauth?.accessToken, expires: oauth?.expiresAt };
  };
  const configured = readJson(path.join(piDir, "claude-agent", "accounts.json"))?.accounts;
  const accounts = Array.isArray(configured)
    ? configured.filter((a: Json) => typeof a?.id === "string" && (a.configDir === null || typeof a.configDir === "string"))
    : [];
  const claude = accounts.length
    ? accounts.map((a: Json) => ({ label: accounts.length === 1 ? "claude" : `claude ${a.id}`,
      logins: keep([claudeCode(a.configDir ?? path.join(home, ".claude"))]) }))
    : [{ label: "claude", logins: keep([
      claudeCode(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude")),
      { source: "Pi", token: pi?.anthropic?.type === "oauth" ? pi.anthropic.access : undefined, expires: pi?.anthropic?.expires },
    ]) }];
  return {
    claude,
    codex: keep([
      { source: "Pi", token: pi?.["openai-codex"]?.access, accountId: pi?.["openai-codex"]?.accountId, expires: pi?.["openai-codex"]?.expires },
      { source: "Codex", token: codex?.access_token, accountId: codex?.account_id },
    ]),
  };
}

async function getJson(url: string, headers: Record<string, string>, fetchImpl: Fetch): Promise<Json> {
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (response.status === 401 || response.status === 403) throw new Error("login expired");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** The first stored login that answers, as an account; its error when none does. */
async function account(label: string, list: Login[], request: (login: Login) => [string, Record<string, string>],
  parse: (data: Json) => UsageWindow[], now: number, fetchImpl: Fetch): Promise<UsageAccount> {
  if (!list.length) return { label, windows: [], error: "not logged in" };
  const errors: string[] = [];
  for (const login of list) {
    if (typeof login.expires === "number" && login.expires <= now * 1000) {
      errors.push(`${login.source}: login expired`);
      continue;
    }
    try { return { label, windows: parse(await getJson(...request(login), fetchImpl)) }; }
    catch (error) { errors.push(`${login.source}: ${(error as Error)?.name === "TimeoutError" ? "timed out" : (error as Error).message}`); }
  }
  return { label, windows: [], error: errors.join("; ") };
}

interface Options { env?: NodeJS.ProcessEnv; home?: string; fetchImpl?: Fetch; now?: number }

/** Fetch every account now. */
export async function fetchUsage({ env = process.env, home = os.homedir(), fetchImpl = fetch, now = Date.now() / 1000 }: Options = {}): Promise<Usage> {
  const { claude, codex } = logins(env, home);
  const claudeRequest = (login: Login): [string, Record<string, string>] => [CLAUDE_URL, {
    Authorization: `Bearer ${login.token}`, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "pi-usage" }];
  const accounts = await Promise.all([
    ...claude.map((a) => account(a.label, a.logins, claudeRequest, claudeWindows, now, fetchImpl)),
    account("codex", codex, (login) => [CODEX_URL, {
      Authorization: `Bearer ${login.token}`, "User-Agent": "pi-usage",
      ...(login.accountId ? { "ChatGPT-Account-Id": login.accountId } : {}),
    }], codexWindows, now, fetchImpl),
  ]);
  return { fetchedAt: Math.round(now), accounts };
}

function cacheFile(env: NodeJS.ProcessEnv, home: string): string {
  return path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "pi-usage.json");
}

/** The cached result when younger than maxAge seconds, else a fresh one (then cached). */
export async function usage({ maxAge = 60, env = process.env, home = os.homedir(), fetchImpl = fetch, now = Date.now() / 1000 }: Options & { maxAge?: number } = {}): Promise<Usage> {
  const file = cacheFile(env, home);
  const cached = readJson(file);
  if (maxAge > 0 && typeof cached?.fetchedAt === "number" && Array.isArray(cached.accounts)
      && now - cached.fetchedAt >= 0 && now - cached.fetchedAt < maxAge) return cached;
  const result = await fetchUsage({ env, home, fetchImpl, now });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(result), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch { /* a cache that can't be written only costs a request */ }
  return result;
}

const USAGE = `Usage: pi-usage [--max-age SECONDS]
Print the subscription usage of this machine's Claude and Codex logins as JSON.
--max-age  reuse a cached result younger than this (default 60; 0: always fetch)`;

async function main(argv: string[]): Promise<void> {
  let maxAge = 60;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--max-age" && /^\d+$/.test(argv[i + 1] ?? "")) maxAge = Number(argv[++i]);
    else if (argv[i] === "-h" || argv[i] === "--help") { console.log(USAGE); return; }
    else { console.error(USAGE); process.exitCode = 2; return; }
  }
  process.stdout.write(`${JSON.stringify(await usage({ maxAge }))}\n`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: Error) => {
    console.error(`pi-usage: ${error.message}`);
    process.exitCode = 1;
  });
}
