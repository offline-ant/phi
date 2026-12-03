import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import path from "node:path";
import type { BrowserSource } from "./broker/protocol.ts";
import { remoteNames, remoteSocketPath, validateRemote } from "./browser-remote.ts";
import { localBrowserUnavailable, socketAvailable } from "./core/process.ts";

/** One concrete browser. */
export type BrowserTarget = "chromium" | "firefox" | "firefox-default-profile" | `remote:${string}`;
/** A fallback entry: a concrete browser, or `remote` for every live published remote. */
export type BrowserCandidate = BrowserTarget | "remote";
/**
 * The one browser that `browser`, `web_search`, and `web_fetch` share: a concrete browser
 * (strict, never replaced), or an ordered fallback list such as `firefox,remote`; `auto` is
 * `chromium,firefox,remote`.
 */
export type BrowserChoice = BrowserTarget | "auto" | `${string},${string}`;

export const AUTO_ORDER: readonly BrowserCandidate[] = ["chromium", "firefox", "remote"];

export interface BrowserSelectionState {
  configured: BrowserChoice;
  override: BrowserChoice | null;
  effective: BrowserChoice;
  source: "override" | "environment" | "default";
  /** The browser a fallback choice last resolved to; null before its first use or for a concrete choice. */
  resolved: BrowserTarget | null;
}

export interface BrowserSelection {
  getState(): BrowserSelectionState;
  setOverride(value: BrowserChoice | null): void;
  /** Record what `choice` resolved to; ignored when the effective choice has changed meanwhile. */
  setResolved(choice: BrowserChoice, target: BrowserTarget): void;
}

const USAGE = "Browser must be chromium | firefox | firefox-default-profile | remote:<name> | auto, or a comma-separated fallback list of those and remote.";

function parseTarget(value: string): BrowserTarget {
  if (value === "chromium" || value === "firefox" || value === "firefox-default-profile") return value;
  if (value.startsWith("remote:")) {
    validateRemote(value.slice("remote:".length));
    return value as BrowserTarget;
  }
  throw new Error(USAGE);
}

export function parseBrowserChoice(value: string): BrowserChoice {
  if (value === "auto") return value;
  if (!value.includes(",")) return parseTarget(value);
  const candidates = value.split(",").map(item => item.trim());
  for (const candidate of candidates) if (candidate !== "remote") parseTarget(candidate);
  if (new Set(candidates).size !== candidates.length) throw new Error(`Browser fallback list repeats an entry: ${value}`);
  return candidates.join(",") as BrowserChoice;
}

/** The ordered fallback of a choice, or undefined for a concrete (strict) browser. */
export function browserCandidates(choice: BrowserChoice): BrowserCandidate[] | undefined {
  if (choice === "auto") return [...AUTO_ORDER];
  return choice.includes(",") ? choice.split(",") as BrowserCandidate[] : undefined;
}

export function createBrowserSelection(environment: NodeJS.ProcessEnv = process.env): BrowserSelection {
  const configured = parseBrowserChoice(environment.PI_BROWSER ?? "auto");
  const source = environment.PI_BROWSER === undefined ? "default" : "environment";
  let override: BrowserChoice | null = null;
  let resolved: { choice: BrowserChoice; target: BrowserTarget } | null = null;
  const effective = () => override ?? configured;
  return {
    getState: () => ({ configured, override, effective: effective(), source: override === null ? source : "override",
      resolved: resolved?.choice === effective() ? resolved.target : null }),
    setOverride(value) { override = value === null ? null : parseBrowserChoice(value); },
    setResolved(choice, target) { if (choice === effective() && browserCandidates(choice)) resolved = { choice, target }; },
  };
}

/** Why a target cannot be used now, or undefined when it looks available; checks run without starting a browser. */
export interface BrowserProbes {
  local(target: "chromium" | "firefox" | "firefox-default-profile"): Promise<string | undefined>;
  remote(name: string): Promise<string | undefined>;
  /** Published remote names, this host's own first. */
  remotes(): string[];
}

export function browserProbes(launch: LocalLaunch): BrowserProbes {
  return {
    async local(target) {
      const reason = await localBrowserUnavailable(target === "chromium" ? "chromium" : "firefox", launch);
      if (reason || target !== "firefox-default-profile") return reason;
      try { await firefoxDefaultProfile(); return undefined; }
      catch (error) { return error instanceof Error ? error.message : String(error); }
    },
    // A stale socket refuses connections; a live tunnel accepts them.
    async remote(name) { return await socketAvailable(remoteSocketPath(name), 1000) ? undefined : "not published (no live tunnel)."; },
    remotes() {
      const own = hostname();
      return remoteNames().sort((a, b) => Number(b === own) - Number(a === own) || a.localeCompare(b));
    },
  };
}

/**
 * The first available browser of a fallback list. The previous result is kept while it stays
 * available, so a session keeps its tabs instead of moving to an earlier entry that became available.
 */
export async function resolveBrowser(candidates: readonly BrowserCandidate[], previous: BrowserTarget | null, probes: BrowserProbes): Promise<BrowserTarget> {
  const targets: BrowserTarget[] = [];
  const skipped: string[] = [];
  for (const candidate of candidates) {
    if (candidate !== "remote") targets.push(candidate);
    else {
      const names = probes.remotes();
      if (!names.length) skipped.push("remote: no published remotes.");
      targets.push(...names.map(name => `remote:${name}` as const));
    }
  }
  const unique = [...new Set(targets)];
  const check = (target: BrowserTarget) => target.startsWith("remote:") ? probes.remote(target.slice("remote:".length)) : probes.local(target as "chromium");
  if (previous && unique.includes(previous) && await check(previous) === undefined) return previous;
  for (const target of unique) {
    if (target === previous) { skipped.push(`${target}: no longer available.`); continue; }
    const reason = await check(target);
    if (reason === undefined) return target;
    skipped.push(`${target}: ${reason}`);
  }
  throw new Error(`No browser in ${candidates.join(",")} is available.\n${skipped.map(line => `- ${line}`).join("\n")}\nTo use a browser on a machine with a display, run /browser-remote-setup in Pi and publish it from there.`);
}

export function browserHeadless(environment: NodeJS.ProcessEnv = process.env): boolean {
  const value = environment.PI_BROWSER_HEADLESS;
  if (value === undefined || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new Error("PI_BROWSER_HEADLESS must be true, false, 1, or 0.");
}

/** `x11Display`: the display for locally launched headed browsers, for example a virtual `:99`; unset detects the desktop's display. */
export interface LocalLaunch { headless: boolean; x11Display?: string }

/** Pi-owned profiles are stable across sessions; the default profile is this user's own Firefox profile. */
export async function browserSource(choice: BrowserTarget, profiles: string, launch: LocalLaunch): Promise<BrowserSource> {
  if (choice.startsWith("remote:")) {
    const remote = choice.slice("remote:".length);
    return { remote, socketPath: remoteSocketPath(remote) };
  }
  const profileDir = choice === "firefox-default-profile" ? await firefoxDefaultProfile() : path.join(profiles, choice);
  const browser = choice === "chromium" ? "chromium" : "firefox";
  // Headless browsers use no display.
  return { browser, profileDir, headless: launch.headless, ...(launch.headless || launch.x11Display === undefined ? {} : { x11Display: launch.x11Display }) };
}

/** profiles.ini: the single install default, else the single profile marked Default=1. */
export async function firefoxDefaultProfile(home = homedir()): Promise<string> {
  const root = path.join(home, ".mozilla", "firefox");
  let text: string;
  try { text = await readFile(path.join(root, "profiles.ini"), "utf8"); }
  catch { throw new Error(`No Firefox profiles.ini in ${root}; start Firefox once to create its default profile.`); }
  const sections: { name: string; values: Map<string, string> }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^\s*\[(.+)\]\s*$/);
    if (header) sections.push({ name: header[1]!, values: new Map() });
    else {
      const pair = line.match(/^\s*([^=;#]+?)\s*=\s*(.*?)\s*$/);
      if (pair && sections.length) sections.at(-1)!.values.set(pair[1]!, pair[2]!);
    }
  }
  const installs = sections.filter(section => section.name.startsWith("Install") && section.values.get("Default"));
  if (installs.length > 1) throw new Error(`Firefox profiles.ini has ${installs.length} install defaults; the default profile is ambiguous.`);
  if (installs.length === 1) return path.resolve(root, installs[0]!.values.get("Default")!);
  const defaults = sections.filter(section => section.name.startsWith("Profile") && section.values.get("Default") === "1" && section.values.get("Path"));
  if (defaults.length !== 1) throw new Error(`Firefox profiles.ini has ${defaults.length ? "several" : "no"} default profiles; the default profile is ambiguous.`);
  const profile = defaults[0]!.values;
  return profile.get("IsRelative") === "0" ? profile.get("Path")! : path.resolve(root, profile.get("Path")!);
}
