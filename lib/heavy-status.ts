// The Agents sidebar reads one snapshot per hc terminal, including concurrent script calls.
import { hostname } from "node:os";
import { hcPlace } from "./hc.ts";

/** The execution host's lock file: one heavy command at a time, from bash or a panel. */
export const HEAVY_LOCK = "/tmp/phi-heavy.lock";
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
