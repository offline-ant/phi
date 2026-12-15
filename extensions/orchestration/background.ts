// Workers the user moved to the background (release.ts): each runs on, and wait({worker}) returns its
// outcome, as often as asked: a returned result can still be lost, as when the user cancels the script
// that waited. Pi replaces this extension on reload and session switches, so leaving the session ends
// them; do({resume}) continues one.
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** What do would have returned for the worker; failures are error results, never rejections. */
export type WorkerOutcome = AgentToolResult<unknown> & { isError?: boolean };

export interface BackgroundWorkers {
  /** Follow a released worker until its outcome; `stop` ends it. */
  add(name: string, outcome: Promise<WorkerOutcome>, stop: AbortController, ctx: ExtensionContext): void;
  /** The worker's outcome, or undefined when no such worker is in the background. */
  get(name: string): Promise<WorkerOutcome> | undefined;
}

const STATUS = "background-workers";

interface Running {
  outcome: Promise<WorkerOutcome>;
  stop: AbortController;
  settled: boolean;
}

export default function backgroundWorkers(pi: ExtensionAPI): BackgroundWorkers {
  const workers = new Map<string, Running>();
  let closed = false;
  const showCount = (ctx: ExtensionContext): void => {
    const running = [...workers.values()].filter((worker) => !worker.settled).length;
    ctx.ui.setStatus(STATUS, running ? `background workers: ${running}` : undefined);
  };

  pi.on("session_shutdown", async () => {
    closed = true;
    for (const worker of workers.values()) worker.stop.abort(new Error("Pi left the session."));
    await Promise.allSettled([...workers.values()].map((worker) => worker.outcome));
    workers.clear();
  });

  return {
    add(name, outcome, stop, ctx) {
      const running: Running = { outcome, stop, settled: false };
      workers.set(name, running);
      showCount(ctx);
      void outcome.then(() => {
        running.settled = true;
        if (closed || workers.get(name) !== running) return;
        showCount(ctx);
        ctx.ui.notify(`Background worker ${name} finished. The agent gets its result with wait({worker: "${name}"}).`, "info");
      });
    },
    get: (name) => workers.get(name)?.outcome,
  };
}
