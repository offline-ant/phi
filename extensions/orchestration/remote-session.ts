// This process's PI_REMOTE target: parsing, resolution on its host, and what local children inherit.
import { posix } from "node:path";
import { REMOTE_ENV, remoteSpec } from "../../lib/remote.ts";
import { remotePathWord, sshRun, validateDestination } from "./ssh.ts";

/** `destination[:path]`; without a path the remote home directory is used. */
export interface RemoteTarget {
  destination: string;
  path?: string;
}

/** A target resolved on the remote host: absolute working and home directories. */
export interface RemoteLocation {
  destination: string;
  cwd: string;
  home: string;
}

/** Parse `destination[:/abs/path]`; a trailing slash is allowed and keeps a final space in the path. */
export function parseRemoteTarget(spec: string): RemoteTarget {
  // Bracketed IPv6 hosts contain colons of their own.
  const hostEnd = spec.startsWith("[") || spec.includes("@[") ? spec.indexOf("]") + 1 : 0;
  const separator = spec.indexOf(":", hostEnd);
  const destination = separator === -1 ? spec : spec.slice(0, separator);
  const remotePath = separator === -1 ? undefined : spec.slice(separator + 1);
  validateDestination(destination);
  if (remotePath && !(remotePath.startsWith("/") || remotePath === "~" || remotePath.startsWith("~/"))) {
    throw new Error(`Remote path in '${spec}' must be absolute or start with ~/ (user@host:/abs/path).`);
  }
  return remotePath === undefined || remotePath === "" ? { destination } : { destination, path: remotePath };
}

/** The PI_REMOTE value for a resolved location; the trailing slash keeps a final space in the path. */
export function formatRemoteLocation(location: Pick<RemoteLocation, "destination" | "cwd">): string {
  return `${location.destination}:${location.cwd}${location.cwd.endsWith("/") ? "" : "/"}`;
}

/**
 * Resolve a target on its host: `path` (else the remote home), then `folder`
 * relative to it. The returned directory exists; connection failures throw.
 */
export async function resolveRemoteLocation(target: RemoteTarget, folder?: string, signal?: AbortSignal): Promise<RemoteLocation> {
  const script = [
    "cd || exit 90",
    "home=$(pwd)",
    ...(target.path === undefined ? [] : [`cd -- ${remotePathWord(target.path)} || exit 91`]),
    ...(folder === undefined ? [] : [`cd -- ${remotePathWord(folder)} || exit 91`]),
    `printf '%s\\0%s\\0' "$home" "$(pwd)"`,
  ].join("\n");
  const result = await sshRun(target.destination, script, { signal });
  const requested = [target.path ?? "~", folder].filter((part) => part !== undefined).join(" + ");
  if (result.code === 90) throw new Error(`Remote home directory on ${target.destination} is unavailable: ${result.stderr.trim()}`);
  if (result.code !== 0) throw new Error(`Remote directory ${target.destination}:${requested} is not accessible: ${result.stderr.trim() || `exit status ${result.code}`}`);
  const [home, cwd] = result.stdout.toString().split("\0");
  if (!home?.startsWith("/") || !cwd?.startsWith("/")) throw new Error(`Unexpected directory output from ${target.destination}: ${JSON.stringify(result.stdout.toString())}`);
  return { destination: target.destination, cwd, home };
}

/** Expand a leading `~` in a tool path argument to the remote home; Pi would expand it locally. */
export function expandRemoteHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return posix.join(home, value.slice(2));
  return value;
}

/** The process's remote target, resolved once and retried after failures. */
export class RemoteSession {
  readonly spec: string;
  readonly target: RemoteTarget | undefined;
  readonly invalid: Error | undefined;
  private resolved: Promise<RemoteLocation> | undefined;

  constructor(spec: string) {
    this.spec = spec;
    try {
      this.target = parseRemoteTarget(spec);
    } catch (error) {
      this.invalid = error instanceof Error ? error : new Error(String(error));
    }
  }

  /** Never falls back to local execution: an invalid or unreachable target rejects. */
  location(signal?: AbortSignal): Promise<RemoteLocation> {
    if (this.invalid) return Promise.reject(new Error(`${REMOTE_ENV} is invalid: ${this.invalid.message}`));
    if (!this.resolved) {
      const pending = resolveRemoteLocation(this.target!);
      this.resolved = pending;
      // A later call reconnects instead of repeating a stale failure.
      pending.catch(() => { if (this.resolved === pending) this.resolved = undefined; });
    }
    const resolved = this.resolved;
    if (!signal) return resolved;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error("Operation aborted"));
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      resolved.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }
}

/** Kept across extension reloads, so a resolved location is not resolved again. */
const sessions = ((globalThis as Record<symbol, unknown>)[Symbol.for("phi:remote-sessions")] ??= new Map()) as Map<string, RemoteSession>;

/** This process's target, or undefined when its tools run locally. */
export function sessionRemote(): RemoteSession | undefined {
  const spec = remoteSpec();
  if (spec === undefined) return undefined;
  let session = sessions.get(spec);
  if (!session) sessions.set(spec, session = new RemoteSession(spec));
  return session;
}

/**
 * Where a local child (worker, fork, panel) of this session runs its tools: this session's target,
 * with `folder` a path on its host relative to its directory. Undefined in a local session.
 */
export async function childRemoteLocation(folder: string | undefined, signal?: AbortSignal): Promise<RemoteLocation | undefined> {
  const remote = sessionRemote();
  if (!remote) return undefined;
  const location = await remote.location(signal);
  return folder === undefined ? location : resolveRemoteLocation({ destination: location.destination, path: location.cwd }, folder, signal);
}
