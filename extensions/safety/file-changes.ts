// Find literal file paths in a bash call and compare eligible files around its execution.
import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readSync, statSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { hasPathLint, isShellScript } from "./lints.ts";

// Inspect quoted strings too: a heredoc or an inline Python script can name a file.
const WORD = /[^\s"'\x60<>=;|&(),:\\]+/g;
const QUOTED = /"([^"\n]*)"|'([^'\n]*)'/g;
const CD = /(?:^|[;&|\n("'])\s*cd\s+(?:--\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|)"']+))/g;
const HEREDOC = /(?<!<)<<(?!<)(-?)\s*(?:"([^"\n]+)"|'([^'\n]+)'|([\w.-]+))/g;
const PATH_CHARS = /^[\p{L}\p{N}_./~+@% -]+$/u;
const MAX_HASH_BYTES = 1024 * 1024;
const SHEBANG_BYTES = 512;

function literal(word: string): boolean {
  return word.length > 0 && PATH_CHARS.test(word) && !word.startsWith("-") && !word.startsWith("//")
    && (!word.startsWith("~") || word === "~" || word.startsWith("~/"));
}

function absolute(word: string, cwd: string): string {
  return resolve(cwd, word === "~" ? homedir() : word.startsWith("~/") ? resolve(homedir(), word.slice(2)) : word);
}

/** The command without heredoc bodies: its shell lines only, so payload text is not read as commands or bare filenames. */
export function shellText(command: string): string {
  const shell: string[] = [];
  const pending: { word: string; stripTabs: boolean }[] = [];
  for (const line of command.split("\n")) {
    const delimiter = pending[0];
    if (delimiter) {
      if ((delimiter.stripTabs ? line.replace(/^\t+/, "") : line) === delimiter.word) pending.shift();
      continue;
    }
    shell.push(line);
    for (const match of line.matchAll(HEREDOC)) {
      pending.push({ word: match[2] ?? match[3] ?? match[4], stripTabs: match[1] === "-" });
    }
  }
  return shell.join("\n");
}

/** A best-effort set of named paths; no variable expansion, shell execution or write parsing. */
export function literalPaths(command: string, cwd: string): Set<string> {
  const bases = new Set([cwd]);
  let directory = cwd;
  const shell = shellText(command);
  for (const match of shell.matchAll(CD)) {
    const word = match[1] ?? match[2] ?? match[3];
    if (!literal(word)) continue;
    directory = absolute(word, directory);
    bases.add(directory);
    // A separate subshell or conditional may have started from the original cwd.
    bases.add(absolute(word, cwd));
  }

  const words = new Set<string>();
  for (const word of command.match(WORD) ?? []) {
    if (word.includes("/") || word.includes(".")) words.add(word);
  }
  // Bare filenames (including extensionless scripts) in shell arguments and quoted literals.
  for (const word of shell.match(WORD) ?? []) words.add(word);
  for (const match of command.matchAll(QUOTED)) words.add(match[1] ?? match[2]);

  const paths = new Set<string>();
  for (const word of words) {
    if (!literal(word) || word === "." || word === ".." || word.endsWith("/")) continue;
    if (isAbsolute(word) || word.startsWith("~/") || word === "~") paths.add(absolute(word, cwd));
    else for (const base of bases) paths.add(absolute(word, base));
  }
  return paths;
}

type Fingerprint = { kind: "content"; digest: string } | { kind: "metadata"; stat: BigIntStats };

/** Includes missing and currently ineligible paths so newly created scripts are checked. */
export type FileSnapshot = Map<string, Fingerprint | undefined>;

export function snapshotFiles(command: string, cwd: string): FileSnapshot {
  return new Map([...literalPaths(command, cwd)].map((file) => [file, fingerprint(file)]));
}

/** Existing lintable files whose content changed, or whose metadata changed above the hash limit. */
export function changedFiles(before: FileSnapshot): string[] {
  const changed: string[] = [];
  for (const [file, previous] of before) {
    const current = fingerprint(file);
    if (!current) continue;
    if (!previous || !sameFingerprint(previous, current)) changed.push(file);
  }
  return changed;
}

function sameFingerprint(left: Fingerprint, right: Fingerprint): boolean {
  if (left.kind === "content" && right.kind === "content") return left.digest === right.digest;
  if (left.kind !== "metadata" || right.kind !== "metadata") return false;
  const a = left.stat;
  const b = right.stat;
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readPrefix(fd: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const count = readSync(fd, buffer, offset, length - offset, offset);
    if (count === 0) break;
    offset += count;
  }
  return buffer.subarray(0, offset);
}

function fingerprint(file: string): Fingerprint | undefined {
  let fd: number | undefined;
  try {
    // Never read a directory, socket, FIFO or device. Recheck after opening in case of replacement.
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return undefined;
    if (!hasPathLint(file) && !isShellScript(readPrefix(fd, SHEBANG_BYTES).toString("utf8"))) return undefined;
    if (stat.size > BigInt(MAX_HASH_BYTES)) return { kind: "metadata", stat };
    const data = readPrefix(fd, Number(stat.size));
    return { kind: "content", digest: createHash("sha256").update(data).digest("hex") };
  } catch {
    // Paths in a command are candidates, not necessarily accessible files.
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
