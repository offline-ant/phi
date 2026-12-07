/**
 * Execution-level safety guards and the sleep lint, for bash, panel_start and panel_send.
 *
 * Commands are parsed, not matched as text: only local commands count, including
 * those behind wrappers (`timeout 300`, `env X=1`, `nice -n 5`) and in local
 * `bash|sh|dash|zsh|fish -c '…'` scripts. Quoted arguments, `ssh` commands and
 * `echo` text and heredoc bodies are not commands. Every guard applies regardless of
 * command length.
 *
 * Pi launches:
 * - local `pi --no-session`, `pi -p` and `pi --print` are always blocked. Use do;
 *   orchestration failures or denied spawning require user guidance via ask.
 *
 * Git safety (other agents may have uncommitted work):
 * - `git restore`: always blocked, except `--staged` without `--worktree`
 *   (it changes only the index).
 * - `git checkout` and `git stash` (except `stash list` and `stash show`): the first
 *   attempt of each exact command is blocked; the same command passes later in the session,
 *   for example after the user approved it in a reply.
 *
 * Sleep lint:
 * - a local `sleep` of 6 seconds or more, or any `sleep` inside a shell loop (polling),
 *   in bash or panel_send: always blocked. Agents should react when something is ready
 *   with the `wait` tool instead of guessing a duration.
 * - `sleep` after `ssh` and in panel_start commands (servers and watchers may
 *   legitimately pace themselves) is ignored.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { shellText } from "./file-changes.ts";

// ── Patterns ────────────────────────────────────────────────────────────

const SHELL_COMMAND_SEPARATORS = new Set([";", "&", "&&", "||", "|", "\n", "("]);
const SHELL_COMMAND_START_KEYWORDS = new Set(["if", "then", "do", "else", "elif", "while", "until"]);

const SLEEP_NOTE =
  "Do not sleep to wait for builds, servers, panels, or processes. Use the `wait` tool, which returns as soon as " +
  "something is ready: wait({panel, match?, timeoutSeconds}) for panel output, its shell prompt, or exit; " +
  "wait({file, match, timeoutSeconds}) for a log line; wait({pid, timeoutSeconds}) for a process. " +
  "Start long-running commands with panel_start, or run them in bash with output to a log file.";
const PI_LAUNCH_NOTE =
  "Direct ephemeral or print-mode Pi launches (`--no-session`, `-p`, `--print`) are not allowed. " +
  "Use `do` for agent work. If this is a workaround for an orchestration failure or denied spawning, " +
  "use `ask` for user guidance; do not try another launch mechanism.";
const SLEEP_LIMIT_SECONDS = 6;
const SLEEP_UNITS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };

const RESTORE_NOTE =
  "Other agents or the user may have uncommitted work. `git restore` is always blocked; " +
  "only `git restore --staged` (index only) passes.";
const ASK_NOTE =
  "Other agents or the user may have uncommitted work. " +
  "Ask the user for permission, then retry the exact same command.";

/** A redirection word; an empty last group means its target is the next word. */
const REDIRECTION_RE = /^(?:\d+|&)?(?:>&|<&|>>|>\||<<<|<<|>|<)(.*)$/;
/** Commands that run their arguments as another command. */
const COMMAND_WRAPPERS = new Set(["command", "env", "exec", "nice", "nohup", "setsid", "stdbuf", "sudo", "time", "timeout"]);
const WRAPPER_DURATION_RE = /^\d+(?:\.\d+)?[smhd]?$/;
const SHELLS = new Set(["bash", "dash", "fish", "sh", "zsh"]);
/** Git options before the subcommand that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

// ── Helpers ─────────────────────────────────────────────────────────────

type PanelStartInput = { name: string; command: string };
type PanelSendInput = { name: string; text?: string; keys?: string[] };
type BashInput = { command: string };
type ShellToken = {
  type: "word" | "operator";
  /** Text with quotes and escapes removed. */
  text: string;
  /** Starts with a quote or escape, so it is literal text rather than a redirection. */
  literalStart: boolean;
};
type ShellInvocation = {
  name: string;
  /** Arguments, without redirections. */
  args: string[];
  hasSshEarlierInPipeline: boolean;
  /** Inside the body or condition of a while, until, or for loop. */
  inLoop: boolean;
};
type GitGuard = "restore" | "checkout" | "stash";

/**
 * Extract the text to check from a tool call event.
 * Returns undefined for tool types we don't inspect.
 */
function extractCommand(event: { toolName: string; input: unknown }): string | undefined {
  if (event.toolName === "bash") return (event.input as Partial<BashInput> | undefined)?.command;
  if (event.toolName === "panel_start") return (event.input as Partial<PanelStartInput> | undefined)?.command;
  if (event.toolName === "panel_send") return (event.input as Partial<PanelSendInput> | undefined)?.text;
  return undefined;
}

function tokenizeShell(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let word = "";
  let inWord = false;
  let literalStart = false;
  let quote: "'" | '"' | undefined;

  const appendWordChar = (char: string) => {
    inWord = true;
    word += char;
  };

  const pushWord = () => {
    if (word.length > 0) tokens.push({ type: "word", text: word, literalStart });
    word = "";
    inWord = false;
    literalStart = false;
  };
  const pushOperator = (text: string) => {
    tokens.push({ type: "operator", text, literalStart: false });
  };

  for (let i = 0; i < command.length; i++) {
    const char = command[i];

    if (quote) {
      if (char === "\\" && quote === '"' && i + 1 < command.length) {
        appendWordChar(command[i + 1]);
        i++;
        continue;
      }
      if (char === quote) {
        quote = undefined;
        continue;
      }
      appendWordChar(char);
      continue;
    }

    if (char === "'" || char === '"') {
      if (!inWord) literalStart = true;
      inWord = true;
      quote = char;
      continue;
    }

    if (char === "\\" && i + 1 < command.length) {
      if (!inWord) literalStart = true;
      appendWordChar(command[i + 1]);
      i++;
      continue;
    }

    if (char === "\n") {
      pushWord();
      pushOperator("\n");
      continue;
    }

    if (/\s/.test(char)) {
      pushWord();
      continue;
    }

    // `&` within a redirection (`2>&1`, `>&2`, `&>log`) is part of that word.
    if (char === "&" && (/[<>]$/.test(word) || command[i + 1] === ">")) {
      appendWordChar(char);
      continue;
    }

    if (char === "|" || char === "&") {
      pushWord();
      const next = command[i + 1];
      if (next === char) {
        pushOperator(char + next);
        i++;
      } else {
        pushOperator(char);
      }
      continue;
    }

    if (char === ";" || char === "(" || char === ")") {
      pushWord();
      pushOperator(char);
      continue;
    }

    appendWordChar(char);
  }

  pushWord();
  return tokens;
}

function isAssignmentWord(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function getLocalShellInvocations(command: string): ShellInvocation[] {
  const invocations: ShellInvocation[] = [];
  let expectingCommand = true;
  let currentInvocation: ShellInvocation | undefined;
  let pipelineHasSsh = false;
  let loopDepth = 0;
  let redirectionTargetPending = false;

  // Heredoc bodies are input data, not commands.
  for (const token of tokenizeShell(shellText(command))) {
    if (token.type === "operator") {
      redirectionTargetPending = false;
      if (token.text === "|") {
        expectingCommand = true;
        currentInvocation = undefined;
        continue;
      }
      if (SHELL_COMMAND_SEPARATORS.has(token.text)) {
        expectingCommand = true;
        currentInvocation = undefined;
        pipelineHasSsh = false;
      }
      continue;
    }

    const word = token.text;
    if (SHELL_COMMAND_START_KEYWORDS.has(word)) {
      if (expectingCommand && (word === "while" || word === "until")) loopDepth++;
      expectingCommand = true;
      currentInvocation = undefined;
      continue;
    }

    if (expectingCommand) {
      if (isAssignmentWord(word)) continue;
      if (word === "done") {
        loopDepth = Math.max(0, loopDepth - 1);
        expectingCommand = false;
        continue;
      }
      if (word === "for") {
        // `for name in words` lists no commands; its body follows `do`.
        loopDepth++;
        currentInvocation = undefined;
        expectingCommand = false;
        continue;
      }
      currentInvocation = { name: word, args: [], hasSshEarlierInPipeline: pipelineHasSsh, inLoop: loopDepth > 0 };
      invocations.push(currentInvocation);
      expectingCommand = false;
      if (commandBasename(word) === "ssh") pipelineHasSsh = true;
      continue;
    }

    if (!currentInvocation) continue;
    const redirection = token.literalStart ? undefined : REDIRECTION_RE.exec(word);
    if (redirectionTargetPending || redirection) {
      redirectionTargetPending = !redirectionTargetPending && redirection?.[1] === "";
    } else {
      currentInvocation.args.push(word);
    }
  }

  return invocations;
}

function commandBasename(command: string): string {
  const parts = command.split("/");
  return parts[parts.length - 1] ?? command;
}

/** Total duration of `sleep` arguments, or undefined when it cannot be determined statically. */
function sleepSeconds(args: string[]): number | undefined {
  let total = 0;
  for (const arg of args) {
    const match = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/.exec(arg);
    if (!match) return undefined;
    total += Number(match[1]) * SLEEP_UNITS[match[2]];
  }
  return total;
}

/** The executable and arguments after wrappers such as `timeout 300` or `env X=1`. */
function unwrappedCommand(invocation: ShellInvocation): string[] {
  const words = [invocation.name, ...invocation.args];
  let index = 0;
  while (COMMAND_WRAPPERS.has(commandBasename(words[index] ?? ""))) {
    index++;
    while (index < words.length && (words[index].startsWith("-") || isAssignmentWord(words[index]) || WRAPPER_DURATION_RE.test(words[index]))) index++;
  }
  return words.slice(index);
}

/** The script of a shell run as `<shell> -c <script>`, possibly behind command wrappers. */
function shellScript(invocation: ShellInvocation): string | undefined {
  const words = unwrappedCommand(invocation);
  if (!SHELLS.has(commandBasename(words[0] ?? ""))) return undefined;
  let command = false;
  for (const word of words.slice(1)) {
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(word)) command = true;
    else if (!word.startsWith("-")) return command ? word : undefined;
  }
  return undefined;
}

function hasBlockedPiLaunch(command: string): boolean {
  return getLocalShellInvocations(command).some((invocation) => {
    const script = shellScript(invocation);
    if (script !== undefined) return hasBlockedPiLaunch(script);
    const [executable, ...args] = unwrappedCommand(invocation);
    if (commandBasename(executable ?? "") !== "pi") return false;
    const end = args.indexOf("--");
    return (end === -1 ? args : args.slice(0, end)).some((arg) =>
      arg === "--no-session" || arg === "-p" || arg === "--print");
  });
}

/** The first guarded git subcommand a local command runs, also inside shell scripts. */
function guardedGit(command: string): GitGuard | undefined {
  for (const invocation of getLocalShellInvocations(command)) {
    const script = shellScript(invocation);
    const guard = script !== undefined ? guardedGit(script) : gitGuard(unwrappedCommand(invocation));
    if (guard) return guard;
  }
  return undefined;
}

function gitGuard([executable, ...args]: string[]): GitGuard | undefined {
  if (commandBasename(executable ?? "") !== "git") return undefined;
  let index = 0;
  while (args[index]?.startsWith("-")) index += GIT_VALUE_OPTIONS.has(args[index]) ? 2 : 1;
  const [subcommand, ...rest] = args.slice(index);
  if (subcommand === "checkout") return "checkout";
  if (subcommand === "stash") return rest[0] === "list" || rest[0] === "show" ? undefined : "stash";
  if (subcommand !== "restore") return undefined;
  const option = (long: string, short: string) =>
    rest.some((arg) => arg === long || (/^-[A-Za-z]+$/.test(arg) && arg.includes(short)));
  return option("--staged", "S") && !option("--worktree", "W") ? undefined : "restore";
}

function hasBlockedSleep(command: string, inLoop = false): boolean {
  return getLocalShellInvocations(command).some((invocation) => {
    if (invocation.hasSshEarlierInPipeline) return false;
    const looping = inLoop || invocation.inLoop;
    const script = shellScript(invocation);
    if (script !== undefined) return hasBlockedSleep(script, looping);
    if (commandBasename(invocation.name) !== "sleep") return false;
    if (looping) return true;
    const seconds = sleepSeconds(invocation.args);
    return seconds === undefined || seconds >= SLEEP_LIMIT_SECONDS;
  });
}

// ── Extension ───────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  // Checkout and stash commands blocked once. Kept for the session: approval usually
  // arrives in the user's next prompt, and the retry must pass then.
  const warned = new Set<string>();
  let enabled = true;

  // ── Toggle command ──────────────────────────────────────────────────
  pi.registerCommand("exec-lints", {
    description: "Toggle exec-lints on/off (git and Pi launch guards, sleep lint)",
    handler: async (_args, ctx) => {
      enabled = !enabled;
      if (ctx.hasUI) {
        ctx.ui.setStatus("exec-lints", enabled ? undefined : "exec-lints OFF");
      }
    },
  });

  pi.on("tool_call", async (event) => {
    if (!enabled) return undefined;
    const command = extractCommand(event);
    if (command == null) return undefined;

    // Pi launches — always block, regardless of earlier attempts.
    if (hasBlockedPiLaunch(command)) {
      return { block: true, reason: `Blocked Pi launch in ${event.toolName}. ${PI_LAUNCH_NOTE}` };
    }

    // sleep — always block in commands the agent waits on; panel_start commands run on their own.
    if (event.toolName !== "panel_start" && hasBlockedSleep(command)) {
      return {
        block: true,
        reason: `Blocked: \`sleep\` in ${event.toolName} command: ${command}. ${SLEEP_NOTE}`,
      };
    }

    // Optional Rust formatter lint. Uncomment to re-enable.
    /*
    if (
      /(?:^|[;&|\n]\s*)cargo\s+fmt\b/.test(command) ||
      /(?:^|[;&|\n]\s*)rustfmt\b/.test(command)
    ) {
      return {
        block: true,
        reason:
          `Blocked: rust formatter in ${event.toolName} command: ${command}. ` +
          "Do not run `cargo fmt`/`rustfmt` — they create large diffs unrelated to the actual change. " +
          "Follow the existing code style in the file instead.",
      };
    }
    */

    const git = guardedGit(command);
    if (git === "restore") {
      return { block: true, reason: `Blocked: \`git restore\` in ${event.toolName} command: ${command}. ${RESTORE_NOTE}` };
    }
    if (git && !warned.has(command)) {
      warned.add(command);
      return {
        block: true,
        reason: `Blocked (first attempt): \`git ${git}\` in ${event.toolName} command: ${command}. ${ASK_NOTE}`,
      };
    }

    return undefined;
  });
}
