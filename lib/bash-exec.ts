// Bash process groups for SSH and local heavy commands. Pi owns the watcher's stdin:
// closing it (also on agent death) kills the group, even during lock acquisition.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { getShellConfig, type BashOperations, type BashToolOptions } from "@earendil-works/pi-coding-agent";
import { heavyRunFunction } from "./heavy-status.ts";

export type ExecOptions = Parameters<BashOperations["exec"]>[2] & { onLocked?: () => void };

/** Keep Pi's selected shell, command and environment. Only the watcher needs bash. */
export function heavyOperations(options: BashToolOptions, onLocked: () => void): BashOperations {
  return {
    exec(command, cwd, run) {
      const exec = { ...run, onLocked };
      if (options.operations) return options.operations.exec(command, cwd, exec);
      const shell = getShellConfig(options.shellPath);
      return watchedBash('"$@"', exec, (script) =>
        spawn("bash", ["-c", script, "bash", shell.shell, ...shell.args, command], { cwd, env: run.env, detached: true }),
        (message) => new Error(`Heavy command failed: ${message}`));
    },
  };
}

const EXIT_DRAIN_MS = 500;
export const ORPHANS = "phi: background processes run on without a heavy slot; run long jobs with panel_start({heavy: true}).";
const STOP_GRACE_MS = 3000;
const EXIT_MARKER = /^PHI_EXIT (\d+)$/m;

// The command gets /dev/null and combined output. Only the wrapper writes status
// to stderr. heavy_run keeps the slot's descriptor out of the entire command tree.
export function watchedBash(
  argv: string,
  options: ExecOptions,
  start: (script: string) => ChildProcessWithoutNullStreams,
  failure: (message: string) => Error,
): Promise<{ exitCode: number | null }> {
  const heavy = options.onLocked !== undefined;
  const run = heavy
    ? `heavy_run sh -c 'echo PHI_LOCKED >&2; exec "$@" 2>&1' sh ${argv}`
    : `${argv} 2>&1`;
  const stopGroup = heavy
    ? `kill -KILL -- -"$child" 2>/dev/null`
    : `kill -TERM -- -"$child" 2>/dev/null; sleep 2; kill -KILL -- -"$child" 2>/dev/null`;
  const script = [
    ...heavy ? [heavyRunFunction()] : [],
    "set -m",
    `${run} </dev/null &`,
    "child=$!",
    `{ cat >/dev/null; ${stopGroup}; } &`,
    "watch=$!",
    `wait "$child"; status=$?`,
    // Best effort: a job left in the command's process group runs on without the lock; setsid escapes this check.
    ...heavy ? [`kill -0 -- -"$child" 2>/dev/null && printf '\\n%s\\n' '${ORPHANS}'`] : [],
    `kill -- -"$watch" 2>/dev/null`,
    `printf 'PHI_EXIT %d\\n' "$status" >&2`,
  ].join("\n");
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const child = start(script);
    let stderr = "";
    let exitCode: number | undefined;
    let stopReason: "aborted" | "timeout" | undefined;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      options.signal?.removeEventListener("abort", onAbort);
      outcome();
    };
    const disconnect = () => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const stop = (reason: "aborted" | "timeout") => {
      if (stopReason || exitCode !== undefined) return;
      stopReason = reason;
      child.stdin.end();
      timers.push(setTimeout(disconnect, STOP_GRACE_MS));
    };
    const onAbort = () => stop("aborted");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const startTimeout = () => {
      if (options.timeout !== undefined && options.timeout > 0) {
        timers.push(setTimeout(() => stop("timeout"), options.timeout * 1000));
      }
    };
    let waiting = heavy;
    if (!waiting) startTimeout();
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk: Buffer) => { if (!settled) options.onData(chunk); });
    child.stderr.on("data", (chunk: Buffer) => {
      if (settled || stopReason) return;
      stderr += chunk.toString();
      if (waiting && stderr.includes("PHI_LOCKED\n")) {
        waiting = false;
        startTimeout();
        options.onLocked?.();
      }
      const match = EXIT_MARKER.exec(stderr);
      if (match && waiting) {
        finish(() => reject(new Error(`Cannot take a heavy slot: ${stderr.slice(0, match.index).trim() || match[0]}`)));
      } else if (match && exitCode === undefined) {
        exitCode = Number(match[1]);
        // Background descendants may keep stdout open; stop waiting for it shortly.
        timers.push(setTimeout(() => {
          disconnect();
          finish(() => resolve({ exitCode: exitCode! }));
        }, EXIT_DRAIN_MS));
      }
    });
    child.on("error", (error) => finish(() => reject(failure(error.message))));
    child.on("close", () => finish(() => {
      if (stopReason === "aborted") reject(new Error("aborted"));
      else if (stopReason === "timeout") reject(new Error(`timeout:${options.timeout}`));
      else if (exitCode !== undefined) resolve({ exitCode });
      else reject(failure(stderr));
    }));
  });
}
