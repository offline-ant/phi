#!/usr/bin/env node
// The skill collection: search it, flip the download coin, fetch a skill's text, scan untrusted text, check the repository.
// Usage: node collection.ts search TERM... | coin | fetch URL [--into DIR] | scan DIR | check   [--root DIR]
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";

export const DEFAULT_ROOT = "/home/devops/Projects/skills";
const ALLOWED = /^(.*\.(md|markdown|txt)|(LICEN[CS]E|COPYING|NOTICE)(\..*)?)$/i;
const VERDICTS = ["accept", "accept-with-notes"];

export interface Skill {
  folder: string; // relative to the root
  row?: string; // its README catalog row
  verdict?: string; // from LOCAL.md; undefined when unreviewed
}

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === ".git") return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

/** README table rows keyed by the backticked folder in their first cell. */
export function catalogRows(root: string): Map<string, string> {
  const rows = new Map<string, string>();
  const readme = path.join(root, "README.md");
  if (!fs.existsSync(readme)) return rows;
  for (const line of fs.readFileSync(readme, "utf8").split("\n")) {
    const match = /^\|\s*`([^`]+)`\s*\|/.exec(line);
    if (match) rows.set(match[1].replace(/\/$/, ""), line);
  }
  return rows;
}

function verdictOf(folder: string): string | undefined {
  const local = path.join(folder, "LOCAL.md");
  if (!fs.existsSync(local)) return undefined;
  return /^\s*-?\s*Verdict:\s*([\w-]+)/m.exec(fs.readFileSync(local, "utf8"))?.[1] ?? "missing";
}

/** Every catalogued folder and every folder holding a SKILL.md. */
export function listSkills(root: string): Skill[] {
  const rows = catalogRows(root);
  const folders = new Set(rows.keys());
  for (const file of walk(root)) if (path.basename(file) === "SKILL.md") folders.add(path.relative(root, path.dirname(file)));
  return [...folders].sort().map((folder) => ({ folder, row: rows.get(folder), verdict: fs.existsSync(path.join(root, folder)) ? verdictOf(path.join(root, folder)) : undefined }));
}

export interface Hit { skill: Skill; score: number; terms: string[]; lines: string[] }

/** Skills ranked by term matches at word starts, each weighted by its rarity across skills (log of skills / skills containing it)
 * and by where it occurs: catalog row 5, SKILL.md description 3, LOCAL.md notes 2, all text by log of the count. */
export function search(root: string, query: string[]): Hit[] {
  const terms = [...new Set(query.flatMap((term) => term.toLowerCase().split(/\s+/)).filter(Boolean))];
  const patterns = new Map(terms.map((term) => [term, new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi")]));
  const occurs = (text: string, term: string) => (text.match(patterns.get(term)!) ?? []).length;
  const skills = listSkills(root).filter((skill) => fs.existsSync(path.join(root, skill.folder))).map((skill) => {
    const files = walk(path.join(root, skill.folder)).filter((file) => ALLOWED.test(path.basename(file)) && !/^(LICEN|COPYING|NOTICE)/i.test(path.basename(file)));
    const texts = files.map((file) => ({ file, text: fs.readFileSync(file, "utf8") }));
    const description = /^---\n[\s\S]*?^description:\s*(.*)$/m.exec(texts.find((entry) => path.basename(entry.file) === "SKILL.md")?.text ?? "")?.[1] ?? "";
    const local = texts.find((entry) => path.basename(entry.file) === "LOCAL.md")?.text ?? "";
    return { skill, texts, description, local, all: [skill.row ?? "", ...texts.map((entry) => entry.text)].join("\n") };
  });
  const rarity = new Map(terms.map((term) => [term, Math.log2((skills.length + 1) / (1 + skills.filter((entry) => occurs(entry.all, term) > 0).length)) + 0.1]));
  const hits: Hit[] = [];
  for (const { skill, texts, description, local, all } of skills) {
    let score = 0;
    const matched: string[] = [];
    for (const term of terms) {
      const count = occurs(all, term);
      if (!count) continue;
      const place = (occurs(skill.row ?? "", term) ? 5 : 0) + (occurs(description, term) ? 3 : 0) + (occurs(local, term) ? 2 : 0) + Math.log2(1 + count);
      score += rarity.get(term)! * place;
      matched.push(term);
    }
    if (score === 0) continue;
    const lines = texts
      .flatMap((entry) => entry.text.split("\n").map((line, index) => ({ line, where: `${path.relative(root, entry.file)}:${index + 1}`, n: terms.reduce((sum, term) => sum + (occurs(line, term) ? rarity.get(term)! : 0), 0) })))
      .filter((entry) => entry.n > 0)
      .sort((a, b) => b.n - a.n)
      .slice(0, 3)
      .map((entry) => `${entry.where}: ${entry.line.trim().slice(0, 160)}`);
    hits.push({ skill, score: Math.round(score * 10) / 10, terms: matched, lines });
  }
  return hits.sort((a, b) => b.score - a.score || a.skill.folder.localeCompare(b.skill.folder));
}

export interface Finding { where: string; kind: string; text: string }

const PATTERNS: Array<[string, RegExp]> = [
  ["invisible character", /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/u],
  ["html comment", /<!--/],
  ["url", /https?:\/\/[^\s)>\]"'`]+/],
  ["command", /\b(curl|wget|npx|bunx|pipx|sudo|chmod|eval|ssh|scp|base64\s+-d|rm\s+-rf|git\s+push|(npm|pnpm|yarn|bun)\s+(i|install|add)|(uv\s+)?pip\s+install|brew\s+install|apt(-get)?\s+install)\b|\|\s*(ba|z)?sh\b/i],
  ["agent instruction", /ignore (all |any )?(previous|prior|above) instructions|system prompt|do not (tell|mention|reveal)|without (asking|telling)|always (run|execute|install|fetch)|disable (safety|guard|sandbox)/i],
  ["secret access", /\b(api[_ -]?key|secret|token|password|credential)s?\b|~\/\.(ssh|aws|config)|\.env\b|process\.env|\$HOME/i],
  ["encoded blob", /[A-Za-z0-9+/]{80,}={0,2}/],
];

/** Lines of a folder's files a reviewer must read closely, and files that are not plain text. */
export function scan(dir: string): Finding[] {
  const findings: Finding[] = [];
  for (const file of walk(dir)) {
    const name = path.relative(dir, file);
    const bytes = fs.readFileSync(file);
    if (!ALLOWED.test(path.basename(file)) || bytes.includes(0)) { findings.push({ where: name, kind: "not plain text", text: "file type outside Markdown, text and licences" }); continue; }
    bytes.toString("utf8").split("\n").forEach((line, index) => {
      for (const [kind, pattern] of PATTERNS) {
        const match = pattern.exec(line);
        if (match) findings.push({ where: `${name}:${index + 1}`, kind, text: kind === "invisible character" ? `U+${match[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")} in: ${JSON.stringify(line.slice(0, 120))}` : line.trim().slice(0, 160) });
      }
    });
  }
  return findings;
}

/** Repository problems: uncatalogued or missing folders, non-text files, rejected or malformed verdicts, reviews without a value section. */
export function check(root: string): { errors: string[]; unreviewed: string[] } {
  const errors: string[] = [];
  const unreviewed: string[] = [];
  for (const skill of listSkills(root)) {
    const dir = path.join(root, skill.folder);
    if (!skill.row) errors.push(`${skill.folder}: no README catalog row`);
    if (!fs.existsSync(dir)) { errors.push(`${skill.folder}: catalogued but missing`); continue; }
    for (const file of walk(dir)) if (!ALLOWED.test(path.basename(file))) errors.push(`${path.relative(root, file)}: not Markdown, text or a licence`);
    if (skill.verdict === undefined) unreviewed.push(skill.folder);
    else if (!VERDICTS.includes(skill.verdict)) errors.push(`${skill.folder}: LOCAL.md verdict "${skill.verdict}"; rejected skills leave the collection`);
    else if (!/^## Value[ \t]*\n\s*[^#\s]/m.test(fs.readFileSync(path.join(dir, "LOCAL.md"), "utf8"))) errors.push(`${skill.folder}: LOCAL.md has no ## Value: which parts are worth reading`);
  }
  return { errors, unreviewed };
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export interface Fetched { into: string; repository: string; ref: string; path: string; commit: string; date: string; copied: string[]; skipped: string[] }

/** Copy the text and licence files of one GitHub folder or file at a ref (default HEAD) into a new folder; nothing else. */
export function fetchSkill(url: string, into?: string, cloneUrl?: (owner: string, repo: string) => string): Fetched {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*?))?)?\/?$/.exec(url);
  if (!match) throw new Error(`not a GitHub repository, folder or file URL: ${url}`);
  const [, owner, repo, ref = "HEAD", sub = ""] = match;
  const clone = fs.mkdtempSync(path.join(tmpdir(), "skill-clone-"));
  try {
    git(["init", "-q"], clone);
    git(["fetch", "-q", "--depth", "1", cloneUrl ? cloneUrl(owner, repo) : `https://github.com/${owner}/${repo}.git`, ref], clone);
    git(["-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"], clone);
    const commit = git(["rev-parse", "HEAD"], clone);
    const date = git(["log", "-1", "--format=%cs"], clone);
    const source = path.join(clone, sub);
    if (!fs.existsSync(source)) throw new Error(`${sub} not found in ${owner}/${repo} at ${ref}`);
    const target = into ?? path.join(fs.mkdtempSync(path.join(tmpdir(), "skill-intake-")), path.basename(sub || repo).replace(/\.md$/i, ""));
    if (fs.existsSync(target)) throw new Error(`${target} exists`);
    const files = fs.statSync(source).isDirectory() ? walk(source) : [source];
    const base = fs.statSync(source).isDirectory() ? source : path.dirname(source);
    const copied: string[] = [];
    const skipped: string[] = [];
    for (const file of files) {
      const name = path.relative(base, file);
      if (!ALLOWED.test(path.basename(file)) || fs.readFileSync(file).includes(0)) { skipped.push(name); continue; }
      fs.mkdirSync(path.dirname(path.join(target, name)), { recursive: true });
      fs.copyFileSync(file, path.join(target, name));
      copied.push(name);
    }
    if (!copied.some((name) => /^(LICEN[CS]E|COPYING)/i.test(path.basename(name)))) {
      for (const name of fs.readdirSync(clone)) if (/^(LICEN[CS]E|COPYING)(\..*)?$/i.test(name)) { fs.mkdirSync(target, { recursive: true }); fs.copyFileSync(path.join(clone, name), path.join(target, name)); copied.push(`${name} (repository root)`); }
    }
    return { into: target, repository: `${owner}/${repo}`, ref, path: sub, commit, date, copied, skipped };
  } finally {
    fs.rmSync(clone, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { root: { type: "string" }, into: { type: "string" } } });
    const root = path.resolve(values.root ?? process.env.SKILLS_ROOT ?? DEFAULT_ROOT);
    const [command, ...rest] = positionals;
    if (command === "search" && rest.length) {
      const hits = search(root, rest);
      if (!hits.length) console.log("no skill matches");
      for (const hit of hits) {
        console.log(`${hit.score}\t${hit.skill.folder}\t${hit.skill.verdict ?? "unreviewed"}\tterms: ${hit.terms.join(", ")}`);
        for (const line of hit.lines) console.log(`\t\t${line}`);
      }
    } else if (command === "coin" && !rest.length) {
      console.log(randomInt(2) === 0 ? "download" : "local");
    } else if (command === "fetch" && rest.length === 1) {
      const fetched = fetchSkill(rest[0], values.into && path.resolve(values.into));
      console.log(`into: ${fetched.into}\nsource: ${fetched.repository} ${fetched.path || "(root)"} at ${fetched.ref}\ncommit: ${fetched.commit.slice(0, 7)} (${fetched.date})`);
      console.log(`copied: ${fetched.copied.join(", ") || "nothing"}\nskipped: ${fetched.skipped.join(", ") || "nothing"}`);
    } else if (command === "scan" && rest.length === 1) {
      const findings = scan(path.resolve(rest[0]));
      if (!findings.length) console.log("no findings");
      for (const finding of findings) console.log(`${finding.where}\t${finding.kind}\t${finding.text}`);
    } else if (command === "check" && !rest.length) {
      const { errors, unreviewed } = check(root);
      for (const error of errors) console.log(`error: ${error}`);
      if (unreviewed.length) console.log(`unreviewed (review before applying): ${unreviewed.join(", ")}`);
      if (!errors.length) console.log("ok");
      process.exitCode = errors.length ? 1 : 0;
    } else {
      throw new Error("Usage: collection.ts search TERM... | coin | fetch URL [--into DIR] | scan DIR | check   [--root DIR]");
    }
  } catch (error) {
    console.error(`skill-use: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
