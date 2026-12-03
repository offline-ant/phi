/**
 * A panel's raw output. hc reads give rendered screens, which drop control sequences and output that
 * scrolls away between reads, so a panel runs its command under `script`, a PTY relay that appends
 * every byte to a log on the panel's machine. The log keeps OSC 133 shell-integration marks (prompt
 * start `A`, input end `B`, command start `C`, command end `D;<status>`), also through ssh.
 */
import { fileURLToPath } from "node:url";
import type { Machine } from "./machine.ts";

const asset = (name: string): string => fileURLToPath(new URL(`./shell/${name}`, import.meta.url));
/** Files that make bash, fish 3 and gdb emit OSC 133 prompt marks. */
export const PROMPT_INTEGRATION = { bash: asset("osc133.bash"), fish: asset("osc133.fish"), gdb: asset("osc133.gdb") };
export const GDB_COMMAND = `gdb -q -x ${PROMPT_INTEGRATION.gdb} -ex 'set pagination off' -ex 'set confirm off'`;
export const PROMPT_INTEGRATION_HINT = "fish 4+ emits them natively; for bash or fish 3, source "
  + `${PROMPT_INTEGRATION.bash} from ~/.bashrc or ${PROMPT_INTEGRATION.fish} from ~/.config/fish/config.fish, copying the file first on other machines. `
  + `Start gdb as \`${GDB_COMMAND} …\`.`;

/**
 * argv for hc that runs `command` in a bash login shell (sh without bash) under `script`, logging to $1.
 * util-linux `script -c` runs its command with $SHELL, so the relay gets /bin/sh and the command its SHELL back.
 */
export function capturedArgv(log: string, command: string): string[] {
  const inner = `if [ -n "\${PHI_PANEL_SHELL+x}" ]; then SHELL=$PHI_PANEL_SHELL; else unset SHELL; fi; unset PHI_PANEL_SHELL; `
    + `c=$PHI_PANEL_COMMAND; unset PHI_PANEL_COMMAND; if command -v bash >/dev/null 2>&1; then exec bash -l -c "$c"; else exec sh -c "$c"; fi`;
  return ["sh", "-c",
    `export PHI_PANEL_COMMAND="$2"; if [ -n "\${SHELL+x}" ]; then export PHI_PANEL_SHELL="$SHELL"; fi; `
    + `if script --version >/dev/null 2>&1; then SHELL=/bin/sh exec script -qfec "$3" "$1"; else exec script -q -F "$1" sh -c "$3"; fi`,
    "phi-panel", log, command, inner];
}

/** util-linux `script` writes these lines around the captured output, even with -q. */
const HEADER_PREFIX = "Script started on ";
const TRAILER_RE = /^Script done on .*\[COMMAND_EXIT_CODE="(\d+)"\]$/;
const MARK_RE = /\x1b\]133;([ABCD])([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const SCAN_CHUNK = 256 * 1024;
const MAX_BACKWARD_SCAN = 16 * 1024 * 1024;
/** Bound on log bytes read per scan and per command output. */
const READ_LIMIT = 2 * 1024 * 1024;

export interface Log {
  machine: Machine;
  file: string;
}

export const logSize = async (log: Log, signal?: AbortSignal): Promise<number> => await log.machine.size(log.file, signal) ?? 0;
const read = (log: Log, start: number, end: number, signal?: AbortSignal): Promise<Buffer> => log.machine.readRange(log.file, start, end, signal);

export interface PromptMark {
  kind: "A" | "B" | "C" | "D";
  /** Byte offset just after the mark. */
  end: number;
  /** Exit status of a `D` mark; for the latest mark, of the nearest preceding `D` in the same read. */
  status?: number;
  /** A `C` mark's command line, when the shell reports it (fish's `cmdline_url`). */
  command?: string;
}

/** Marks in `bytes` (decoded as latin1 so string indices are byte offsets). */
export function marksIn(bytes: Buffer, base: number): PromptMark[] {
  const marks: PromptMark[] = [];
  for (const match of bytes.toString("latin1").matchAll(MARK_RE)) {
    const kind = match[1] as PromptMark["kind"];
    const status = kind === "D" ? Number.parseInt(match[2].replace(/^;/, ""), 10) : NaN;
    let command: string | undefined;
    const encoded = kind === "C" ? /;cmdline_url=([^;]*)/.exec(match[2])?.[1] : undefined;
    if (encoded !== undefined) {
      try { command = decodeURIComponent(encoded); } catch { command = encoded; }
    }
    marks.push({ kind, end: base + match.index + match[0].length, ...Number.isFinite(status) && { status }, ...command !== undefined && { command } });
  }
  return marks;
}

/** The latest mark before `end`, scanning backwards in bounded chunks. */
export async function lastPromptMark(log: Log, end: number, signal?: AbortSignal): Promise<PromptMark | undefined> {
  let stop = end;
  while (stop > 0 && end - stop < MAX_BACKWARD_SCAN) {
    // Chunks overlap so a mark split across a boundary is seen whole.
    const start = Math.max(0, stop - SCAN_CHUNK);
    const marks = marksIn(await read(log, start, Math.min(end, stop + 256), signal), start);
    const mark = marks.at(-1);
    if (mark) return { ...mark, status: marks.findLast((candidate) => candidate.kind === "D")?.status };
    stop = start;
  }
  return undefined;
}

/**
 * Whether input sent at offset `input` reaches a shell that reports its prompt:
 * `prompt` (marks followed the input, or the last mark left a shell at its prompt), `program`
 * (a marked shell started a command and nothing marked since: ssh, a REPL, an unmarked shell),
 * or `none` (no marks ever).
 */
export type PromptReporting = { kind: "prompt" } | { kind: "program"; command?: string; mark: number } | { kind: "none" };

export async function promptReporting(log: Log, end: number, input = end, signal?: AbortSignal): Promise<PromptReporting> {
  const latest = await lastPromptMark(log, end, signal);
  if (!latest) return { kind: "none" };
  if (latest.end > input || latest.kind !== "C") return { kind: "prompt" };
  return { kind: "program", mark: latest.end, ...latest.command !== undefined && { command: latest.command } };
}

/** Why a wait without match cannot see this input finish, or undefined when it can. */
export function promptWarning(reporting: PromptReporting): string | undefined {
  if (reporting.kind === "prompt") return undefined;
  const consequence = "so wait without match cannot tell when input is done";
  if (reporting.kind === "program") {
    return `Warning: Input goes to ${reporting.command ? `\`${reporting.command}\`` : "a running command"}, which shows no OSC 133 prompt marks (for example ssh to a host without shell integration), ${consequence}; it ends only when that command exits. Use wait with match, or install shell integration where that shell runs: ${PROMPT_INTEGRATION_HINT}`;
  }
  return `Warning: Input goes to the panel's command, which has shown no OSC 133 prompt marks, ${consequence}; it ends only when that command exits. Use wait with match. If that command is a shell or gdb, it can report its prompt: ${PROMPT_INTEGRATION_HINT}`;
}

/** Terminal output as plain text: control sequences removed, carriage-return overwrites resolved. */
export function plainLine(raw: string): string {
  const text = raw
    .replace(/\x1b[\]P_^X][\s\S]*?(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]|\x1b[ -/]+[0-~]|\x1b[=>78]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, (char) => char === "\r" ? char : "")
    .replace(/\r+$/, "");
  return text.split("\r").findLast((segment) => segment.trim() !== "") ?? "";
}

interface OutputLine { text: string; end: number }
export interface OutputChunk {
  lines: OutputLine[];
  /** Text after the final newline, not consumed. */
  partial?: OutputLine;
  marks: PromptMark[];
  /** Exit status `script` recorded when the command ended. */
  exitStatus?: number;
  /** First byte not consumed as a complete line. */
  next: number;
}

/** Lines, marks and the exit trailer of `buffer`, which starts at offset `start`. */
export function parseOutput(buffer: Buffer, start: number): OutputChunk {
  const chunk: OutputChunk = { lines: [], marks: [], next: start };
  let lineStart = 0;
  while (lineStart < buffer.length) {
    const newline = buffer.indexOf(0x0a, lineStart);
    const lineEnd = newline < 0 ? buffer.length : newline + 1;
    const bytes = buffer.subarray(lineStart, newline < 0 ? lineEnd : newline);
    const offset = start + lineStart;
    chunk.marks.push(...marksIn(bytes, offset));
    const text = plainLine(bytes.toString("utf8"));
    if (newline < 0) {
      if (text !== "") chunk.partial = { text, end: start + lineEnd };
      break;
    }
    lineStart = lineEnd;
    chunk.next = start + lineEnd;
    if (offset === 0 && text.startsWith(HEADER_PREFIX)) continue;
    const trailer = TRAILER_RE.exec(text);
    if (trailer) { chunk.exitStatus = Number(trailer[1]); continue; }
    chunk.lines.push({ text, end: start + lineEnd });
  }
  return chunk;
}

export type ScanOutcome = { kind: "matched"; line: string } | { kind: "prompt"; status?: number };
export interface OutputScan {
  /** The first match, or command end after `promptAfter`, and the offset just after it. */
  found?: { outcome: ScanOutcome; end: number };
  lines: string[];
  next: number;
  /** Output remains beyond this bounded read. */
  more: boolean;
  exitStatus?: number;
}

/**
 * Examine output from `offset` for the first line matching `match` or, after `promptAfter`, the first
 * command end: `D;<status>`, or a prompt start `A` without one (fish's empty line, a nested shell's first prompt).
 */
export async function scanOutput(log: Log, offset: number, match: RegExp | undefined, promptAfter: number | undefined, signal?: AbortSignal): Promise<OutputScan> {
  const size = await logSize(log, signal);
  if (size < offset) offset = 0;
  const end = Math.min(size, offset + READ_LIMIT);
  const chunk = parseOutput(await read(log, offset, end, signal), offset);
  // A line longer than the read limit is examined in pieces.
  if (chunk.next === offset && end < size && chunk.partial) {
    chunk.lines.push(chunk.partial);
    chunk.partial = undefined;
    chunk.next = end;
  }
  const candidates = [...chunk.lines, ...chunk.partial ? [chunk.partial] : []];
  let found: OutputScan["found"];
  if (match) {
    const line = candidates.find((candidate) => match.test(candidate.text));
    if (line) found = { outcome: { kind: "matched", line: line.text }, end: line.end };
  }
  if (promptAfter !== undefined) {
    const done = chunk.marks.find((mark) => mark.end > promptAfter && (mark.kind === "A" || mark.kind === "D"));
    if (done && (!found || done.end < found.end)) found = { outcome: { kind: "prompt", ...done.status !== undefined && { status: done.status } }, end: done.end };
  }
  const stop = found?.end;
  const lines = stop !== undefined ? candidates.filter((line) => line.end <= stop) : chunk.lines;
  return {
    ...found && { found },
    lines: lines.map((line) => line.text),
    next: found ? Math.max(found.end, chunk.next) : chunk.next,
    more: end < size,
    ...chunk.exitStatus !== undefined && { exitStatus: chunk.exitStatus },
  };
}

/**
 * Plain output of a line typed at offset `input`, up to `end`: from its command start `C`, or, for
 * programs that mark none (gdb, unmarked shells), after the echoed input line.
 */
export async function commandOutput(log: Log, input: number, end: number, signal?: AbortSignal): Promise<string> {
  const start = Math.max(input, end - READ_LIMIT);
  const buffer = await read(log, start, end, signal);
  const marks = marksIn(buffer, start);
  const commandStart = marks.find((mark) => mark.kind === "C");
  // A prompt start without a command end means no command ran (fish's empty line).
  const noCommand = start === input && marks.some((mark) => mark.kind === "A") && !marks.some((mark) => mark.kind === "D");
  const echoEnd = buffer.indexOf(0x0a);
  const body = commandStart ? buffer.subarray(commandStart.end - start) : noCommand || echoEnd < 0 ? Buffer.alloc(0) : buffer.subarray(echoEnd + 1);
  const lines = body.toString("utf8").split("\n").map(plainLine).filter((line) => !TRAILER_RE.test(line));
  while (lines.length && lines.at(-1)!.trim() === "") lines.pop();
  return lines.join("\n");
}

/** Plain output from `start` to `end`, bounded to the last bytes, without trailing blank lines. */
export async function outputSince(log: Log, start: number, end: number, signal?: AbortSignal): Promise<string> {
  const from = Math.max(start, end - READ_LIMIT);
  const chunk = parseOutput(await read(log, from, end, signal), from);
  const lines = [...chunk.lines, ...chunk.partial ? [chunk.partial] : []].map((line) => line.text);
  while (lines.length && lines.at(-1)!.trim() === "") lines.pop();
  return lines.join("\n");
}
