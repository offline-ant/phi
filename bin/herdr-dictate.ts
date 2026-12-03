// herdr-dictate: one `pi-sound dictate` recording that a Herdr mod can start, watch, stop and
// cancel through separate short commands (a mod's exec returns only when its program ends).
//
//   herdr-dictate run ID [DICTATE-ARGS...]  record; print the final (or error/cancelled) JSON line
//   herdr-dictate path ID                   print the state file a watcher reads while it records
//   herdr-dictate stop ID                   end the recording and transcribe what was said
//   herdr-dictate cancel ID                 end it without a result
//
// While it runs, <dir>/ID.json holds {pid, ready, text}: whether the microphone records and the
// latest partial transcript, replaced atomically per pi-sound line. <dir>/ID.pid names the
// running helper; stop sends it SIGUSR1 (it closes pi-sound's standard input, which stops
// capture and finalizes) and cancel SIGUSR2 (it interrupts pi-sound). Both files go when the
// run ends. <dir> is $XDG_RUNTIME_DIR/herdr-dictate, else ~/.cache/herdr-dictate (mode 0700).

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const USAGE = `Usage: herdr-dictate run ID [pi-sound dictate args...]
       herdr-dictate path|stop|cancel ID
ID: 1-64 letters, digits, - or _.`;

type Env = NodeJS.ProcessEnv;
type Message = { type: string; [key: string]: unknown };
type Out = (line: Message) => void;

export function stateDir(env: Env = process.env): string {
  return path.join(env.XDG_RUNTIME_DIR || path.join(os.homedir(), ".cache"), "herdr-dictate");
}

function files(id: string, env: Env) {
  const dir = stateDir(env);
  return { dir, state: path.join(dir, `${id}.json`), pid: path.join(dir, `${id}.pid`) };
}

function writeAtomic(file: string, text: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/** The pid of the helper recording as ID, or null when none runs. */
function runningPid(pidFile: string): number | null {
  let pid: number;
  try { pid = Number(fs.readFileSync(pidFile, "utf8").trim()); } catch { return null; }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try { process.kill(pid, 0); return pid; } catch { return null; }
}

function run(id: string, args: string[], env: Env, out: Out): Promise<number> {
  const { dir, state, pid } = files(id, env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (runningPid(pid)) {
    out({ type: "error", message: `A recording named ${id} already runs.` });
    return Promise.resolve(1);
  }
  writeAtomic(pid, `${process.pid}\n`);
  const current = { pid: process.pid, ready: false, text: "" };
  writeAtomic(state, JSON.stringify(current));

  const child = spawn("pi-sound", ["dictate", ...args], {
    stdio: ["pipe", "pipe", "pipe"], env,
  });
  let result: Message | null = null;
  let answered = () => {};
  let cancelled = false;
  let stderrTail = "";
  child.stdin.on("error", () => {});
  child.stderr.on("data", (chunk) => { stderrTail = (stderrTail + chunk).slice(-2000); });
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.type === "ready") current.ready = true;
    else if (message?.type === "partial" && typeof message.text === "string") current.text = message.text;
    else if (message?.type === "final" || message?.type === "error") { result = message; answered(); return; }
    else return;
    try { writeAtomic(state, JSON.stringify(current)); } catch { /* the watcher keeps the last state */ }
  });

  const stop = () => child.stdin.end();
  const cancel = () => { cancelled = true; child.kill("SIGINT"); };
  process.on("SIGUSR1", stop);
  process.on("SIGUSR2", cancel);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, cancel);

  return new Promise((resolve) => {
    let finished = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (finished) return;
      finished = true;
      for (const file of [state, pid]) fs.rmSync(file, { force: true });
      if (result) out(result);
      else if (cancelled) out({ type: "cancelled" });
      else {
        const reason = stderrTail.trim().split("\n").pop()
          || (signal ? `pi-sound killed by ${signal}` : `pi-sound exited ${code}`);
        out({ type: "error", message: reason });
      }
      resolve(result?.type === "final" || (cancelled && !result) ? 0 : 1);
    };
    child.on("error", (error) => {
      result = { type: "error", message: (error as NodeJS.ErrnoException).code === "ENOENT" ? "pi-sound is not on PATH" : error.message };
    });
    child.on("close", finish);
    // The final (or error) line is the answer: report it at once instead of waiting for pi-sound
    // to exit (a speech connection can take seconds to close), and end pi-sound shortly after.
    answered = () => {
      finish(0, null);
      child.kill("SIGTERM");
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
      child.unref();
    };
    if (result) answered();
  });
}

function signalRunning(id: string, signal: NodeJS.Signals, env: Env): number {
  const pid = runningPid(files(id, env).pid);
  if (!pid) return 1;
  process.kill(pid, signal);
  return 0;
}

export async function main(argv: string[], env: Env = process.env, out: Out = (line) => { process.stdout.write(`${JSON.stringify(line)}\n`); }): Promise<number> {
  const [command, id, ...rest] = argv;
  if (!command || !/^[A-Za-z0-9_-]{1,64}$/.test(id ?? "") || (command !== "run" && rest.length)) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  switch (command) {
    case "run": return run(id, rest, env, out);
    case "path": process.stdout.write(`${files(id, env).state}\n`); return 0;
    case "stop": return signalRunning(id, "SIGUSR1", env);
    case "cancel": return signalRunning(id, "SIGUSR2", env);
    default: process.stderr.write(`${USAGE}\n`); return 2;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error: Error) => {
    process.stderr.write(`herdr-dictate: ${error.message}\n`);
    process.exitCode = 1;
  });
}
