// SSH transport for PI_REMOTE: one multiplexed OpenSSH connection per destination, shared by every Pi
// process of this user (the first call starts a ControlPersist master, later calls reuse it; the control
// path `${TMPDIR:-/tmp}/pi-ssh-<uid>/%C` is a contract with devices' connect-pi). Remote login shells vary
// (fish, zsh, bash), so each remote command is a fixed bootstrap of characters every shell passes through
// unchanged; the real script travels base64-encoded and runs under bash.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { watchedBash, type ExecOptions } from "../../lib/bash-exec.ts";

const CONTROL_PERSIST_SECONDS = 600;
/** sshd hands the remote command to the login shell as one argument; Linux limits one argument to 128 KiB. */
const MAX_REMOTE_COMMAND_BYTES = 120_000;

/** The SSH transport failed (OpenSSH exit status 255), as opposed to a remote command failing. */
export class SshError extends Error {
  override name = "SshError";
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A remote path as a shell word, expanding a leading `~` to the remote home directory. */
export function remotePathWord(value: string): string {
  if (value === "~") return `"$HOME"`;
  if (value.startsWith("~/")) return `"$HOME"/${shellQuote(value.slice(2))}`;
  return shellQuote(value);
}

/** Private per-user directory for control sockets; refuses a directory others could use. */
export function sshControlDirectory(): string {
  const uid = process.getuid?.() ?? 0;
  const directory = path.join(os.tmpdir(), `pi-ssh-${uid}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error(`SSH control directory ${directory} must be a private (0700) directory owned by this user.`);
  }
  return directory;
}

export function sshOptions(): string[] {
  return [
    "-o", "BatchMode=yes",
    "-o", "ControlMaster=auto",
    "-o", `ControlPersist=${CONTROL_PERSIST_SECONDS}`,
    // %C hashes the connection identity, keeping socket paths short and per target.
    "-o", `ControlPath=${path.join(sshControlDirectory(), "%C")}`,
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "LogLevel=ERROR",
  ];
}

export function validateDestination(destination: string): string {
  if (!destination || destination.startsWith("-") || /[\s\u0000-\u001f\u007f]/.test(destination)) {
    throw new Error(`Invalid SSH destination '${destination}'.`);
  }
  return destination;
}

/** The remote command for a bash script, independent of the remote login shell's syntax. */
export function remoteCommand(script: string): string {
  const encoded = Buffer.from(script).toString("base64");
  const command = `exec bash -c 'eval "$(printf %s ${encoded} | base64 -d)"'`;
  if (command.length > MAX_REMOTE_COMMAND_BYTES) {
    throw new Error(`Remote command is too large for SSH (${command.length} bytes encoded, limit ${MAX_REMOTE_COMMAND_BYTES}). Write long scripts to a file first.`);
  }
  return command;
}

/** Argv for an interactive command in a terminal panel. */
export function remoteTerminalArgv(destination: string, cwd: string, command: string): string[] {
  const script = `cd -- ${shellQuote(cwd)} || exit 1\nexec bash -l -c ${shellQuote(command)}`;
  return ["ssh", ...sshOptions(), "-t", validateDestination(destination), remoteCommand(script)];
}

function transportError(destination: string, stderr: string): SshError {
  return new SshError(`SSH connection to ${destination} failed: ${stderr.trim() || "ssh exited with status 255"}`);
}

export interface SshRunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** Run a short bash script remotely and collect its output. Transport failures throw SshError. */
export function sshRun(
  destination: string,
  script: string,
  options: { stdin?: Buffer | string; signal?: AbortSignal } = {},
): Promise<SshRunResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("Operation aborted"));
      return;
    }
    const child = spawn("ssh", [...sshOptions(), "-T", validateDestination(destination), remoteCommand(script)], {
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    let stderr = "";
    const onAbort = () => child.kill();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    if (options.stdin !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(options.stdin);
    }
    child.on("error", (error) => {
      options.signal?.removeEventListener("abort", onAbort);
      reject(new SshError(`Could not run ssh for ${destination}: ${error.message}`));
    });
    child.on("close", (code) => {
      options.signal?.removeEventListener("abort", onAbort);
      if (options.signal?.aborted) reject(new Error("Operation aborted"));
      else if (code === 255 || code === null) reject(transportError(destination, stderr));
      else resolve({ code, stdout: Buffer.concat(stdout), stderr });
    });
  });
}

/** Stream a remote command. Keep the SSH channel open until the command exits or Pi cancels it. */
export function sshExec(destination: string, command: string, cwd: string, options: ExecOptions) {
  return watchedBash(`bash -c ${shellQuote(command)}`, options, (script) => {
    const cd = `cd -- ${shellQuote(cwd)} 2>&1 || { printf 'PHI_EXIT 1\\n' >&2; exit 1; }`;
    return spawn("ssh", [...sshOptions(), "-T", validateDestination(destination), remoteCommand(`${cd}\n${script}`)]);
  }, (message) => transportError(destination, message));
}
