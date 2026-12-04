// PI_REMOTE: an SSH target where this Pi runs its file and shell tools (extensions/orchestration/remote.ts).
// Areas whose local tools or context would be wrong there stand down when it is set.

/** Environment variable naming the SSH target, `destination[:/abs/path]`. */
export const REMOTE_ENV = "PI_REMOTE";

/** This process's target as given, or undefined when tools run locally. */
export function remoteSpec(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[REMOTE_ENV] || undefined;
}
