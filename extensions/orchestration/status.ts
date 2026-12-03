// /orchestration: this Pi's hc place, machines and phi terminals; the `orchestration-waiting` status
// while an agent only waits on workers; ending owned terminals on other machines when Pi quits.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hcMachines, hcPlace, hcTerminals, type HcTerminal } from "../../lib/hc.ts";
import { endOwnedTerminals } from "./runner.ts";

/** Extension status key frontends read; its text is "waiting" while set. */
export const WAITING_STATUS_KEY = "orchestration-waiting";
const WAITING_TOOLS = new Set(["do", "microdo", "delegate", "fresh_look", "wait"]);

/** True when tools run and every running leaf (a call with no running child) is a waiting tool. */
export function onlyWaiting(running: ReadonlyMap<string, { name: string; parent?: string }>): boolean {
  if (running.size === 0) return false;
  const parents = new Set([...running.values()].flatMap((tool) => tool.parent === undefined ? [] : [tool.parent]));
  return [...running].every(([id, tool]) => parents.has(id) || WAITING_TOOLS.has(tool.name));
}

function line(terminal: HcTerminal): string {
  const status = terminal.status?.state ? ` ${terminal.status.state}` : "";
  const ended = terminal.state === "finished" ? ` exited${terminal.exit_code != null ? ` ${terminal.exit_code}` : ""}` : "";
  return `  ${terminal.labels["phi.name"]} [${terminal.labels.phi}] ${terminal.address}${status}${ended} — ${terminal.cwd}`;
}

export async function orchestrationReport(signal?: AbortSignal): Promise<string> {
  const place = hcPlace();
  if (!place) return "Not in an hc terminal: workers, panels and forks need one. Start Pi with `hc run pi` or from the Herdr app.";
  const [hello, machines, phi] = await Promise.all([
    place.hc.call<{ core: { name: string; id: string }; version: string }>("hello", { generation: 1 }, { signal }),
    hcMachines(place.hc, signal),
    hcTerminals(place.hc, {}, signal).then((terminals) => terminals.filter((terminal) => terminal.labels.phi)),
  ]);
  const own = phi.filter((terminal) => terminal.labels["phi.parent"] === place.terminal && terminal.labels.phi !== "panel");
  const panels = phi.filter((terminal) => terminal.labels.phi === "panel");
  return [
    `hc ${hello.version} on ${hello.core.name}, terminal ${place.terminal} (${place.hc.socket})`,
    `Machines: ${machines.length ? machines.map((machine) => `${machine.name} (${machine.state})`).join(", ") : "none (hc machine add)"}`,
    `Workers and forks of this terminal:${own.length ? `\n${own.map(line).join("\n")}` : " none"}`,
    `Panels:${panels.length ? `\n${panels.map(line).join("\n")}` : " none"}`,
  ].join("\n");
}

export default function statusExtension(pi: ExtensionAPI): void {
  pi.registerCommand("orchestration", {
    description: "Show this Pi's hc terminal, hc machines, its workers and forks, and all panels",
    async handler(_args, ctx) {
      const text = await orchestrationReport(ctx.signal);
      if (ctx.hasUI) ctx.ui.notify(text, "info");
      else pi.sendMessage({ customType: "phi:orchestration", content: text, display: true });
    },
  });

  const running = new Map<string, { name: string; parent?: string }>();
  let waiting = false;
  const publish = (ctx: ExtensionContext): void => {
    const next = onlyWaiting(running);
    if (next === waiting) return;
    waiting = next;
    ctx.ui.setStatus(WAITING_STATUS_KEY, next ? "waiting" : undefined);
  };
  pi.on("tool_execution_start", (event, ctx) => {
    running.set(event.toolCallId, { name: event.toolName, ...event.parentToolCallId !== undefined && { parent: event.parentToolCallId } });
    publish(ctx);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    running.delete(event.toolCallId);
    publish(ctx);
  });

  pi.on("session_shutdown", async (event) => {
    if (event.reason === "quit") await endOwnedTerminals();
  });
}
