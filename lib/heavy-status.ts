// The Agents sidebar reads one snapshot per hc terminal, including concurrent script calls.
import { hostname } from "node:os";
import { hcPlace } from "./hc.ts";

/** Prefix of the execution host's heavy slot files, `<prefix>.<n>.lock`; tests point it elsewhere. */
const lockPrefix = (): string => process.env.PHI_HEAVY_LOCK || "/tmp/phi-heavy";

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Shell function `heavy_run CMD...`: runs CMD in one of the execution host's heavy slots, one per
 * 16 cores (at least one), with PHI_HEAVY=1. The slot is this shell's open descriptor, so it ends
 * with this shell; CMD and its descendants never inherit it. A host without flock fails.
 */
export function heavyRunFunction(): string {
  return [
    "heavy_run() {",
    "  command -v flock >/dev/null || { echo 'heavy: flock (util-linux) is missing' >&2; return 1; }",
    '  n=$(( $(nproc 2>/dev/null || echo 16) / 16 )); [ "$n" -ge 1 ] || n=1',
    "  while :; do",
    "    i=0",
    '    while [ "$i" -lt "$n" ]; do',
    `      f=${quote(lockPrefix())}.$i.lock`,
    // Created world-writable and opened read-only, so agents of other accounts share the slots.
    '      (umask 0; : >>"$f") 2>/dev/null',
    '      exec 9<"$f" || return 1',
    '      if flock -n 9; then PHI_HEAVY=1 "$@" 9<&-; s=$?; exec 9<&-; return "$s"; fi',
    "      i=$((i + 1))",
    "    done",
    "    sleep 1",
    "  done",
    "}",
  ].join("\n");
}
/** hc label with {host, pid?, jobs: [{command, running, since}]}; panels carry no pid. */
export const HEAVY_LABEL = "phi.heavy";

const jobs = new Set<{ command: string; running: boolean; since: number }>();
let published = Promise.resolve();

// hc persists labels. Show the executable and common build verbs, never arbitrary
// arguments, environment values or the body of a shell script.
export function commandSummary(command: string): string {
  const first = command.trimStart().replace(/^cd\s+[^;&|\n]+(?:&&|;|\n)\s*/, "");
  const name = /^(?:[\w.+-]*\/)*([\w.+-]{1,48})(?=\s|$)/.exec(first);
  if (!name) return "bash";
  const verb = /^\s+(build|test|check|run|bench|install|compile)(?=\s|$)/.exec(first.slice(name[0].length));
  return verb ? `${name[1]} ${verb[1]}` : name[1];
}

/** The host part of an SSH destination or hc machine name; this machine's name without one. */
export const hostOf = (destination?: string): string => destination?.split("@").at(-1) ?? hostname();

/** Publish queue and execution times without putting hc on the command's critical path. */
export function heavyStatus(command: string, destination?: string) {
  const place = hcPlace();
  if (!place) return;
  const { hc, terminal } = place;
  const host = hostOf(destination);
  const job = { command: commandSummary(command), running: false, since: Date.now() };
  const publish = () => {
    const value = jobs.size ? JSON.stringify({ pid: process.pid, host, jobs: [...jobs] }) : "";
    // Order writes so a slow queue notification cannot overwrite a later release.
    published = published.then(async () => {
      await hc.call("terminal.label", { terminal, labels: { [HEAVY_LABEL]: value } }, { timeoutMs: 1000 });
    }).catch(() => { /* Display only: losing hc must not fail the build. */ });
  };
  jobs.add(job);
  publish();
  return {
    acquired() {
      job.running = true;
      job.since = Date.now();
      publish();
    },
    finish() {
      jobs.delete(job);
      publish();
    },
  };
}
