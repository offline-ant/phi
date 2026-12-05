// The session's interface: minimal (bash, code and a short preamble; the default) or full.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { INTERFACE_ENTRY, INTERFACE_MODES, isInterfaceMode, recordedInterface, sessionInterface, type InterfaceMode, type InterfaceRecord } from "../../lib/interface.ts";
import code, { CODE_TOOL, CODEMODE_TOOL, DECLARED_TOOLS } from "./code.ts";

export const INTERFACE_FLAG = "interface";

/** Replaces Pi's preamble, tool list, rules and docs sections; project context, skills and cwd stay. */
export const PREAMBLE = `You are a coding agent running in pi. You have two tools: bash, and code, which runs JavaScript that calls every other tool as \`tools.<name>(args)\`. Its description lists their names; read a tool's description with \`await describeTool(name)\` before its first use. How you approach the task is yours to decide. A reply without a tool call ends your turn: say what you produced and where.`;

export default function interfaceArea(pi: ExtensionAPI): void {
  code(pi);
  pi.registerFlag(INTERFACE_FLAG, {
    description: `Run this session with the ${INTERFACE_MODES.join(" or ")} interface and record it (default: the recorded one, else minimal)`,
    type: "string",
  });
  pi.on("session_start", (_event, ctx) => record(pi, ctx));
  pi.on("before_agent_start", (event, ctx) => {
    const mode = sessionInterface(ctx.sessionManager.getBranch());
    activate(pi, mode);
    if (mode === "minimal") event.systemPromptOptions.customPrompt = PREAMBLE;
  });
}

/** Records the flag's interface when it differs from the branch's, and the default on a branch without one. */
function record(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const flag = pi.getFlag(INTERFACE_FLAG);
  if (flag !== undefined && !isInterfaceMode(flag)) {
    throw new Error(`--${INTERFACE_FLAG} must be ${INTERFACE_MODES.join(" or ")}, not ${JSON.stringify(flag)}.`);
  }
  const branch = ctx.sessionManager.getBranch();
  const mode: InterfaceMode = flag ?? sessionInterface(branch);
  if (recordedInterface(branch) !== mode) pi.appendEntry(INTERFACE_ENTRY, { mode } satisfies InterfaceRecord);
}

/**
 * Sets the interface's tools just before Pi applies the loadout, after phi's `/tools` selection,
 * worker requests and Pi's own activations (MCP enabling codemode). Minimal keeps bash and code and
 * drops Pi's codemode, whose notes would otherwise be added to bash; full drops code.
 */
function activate(pi: ExtensionAPI, mode: InterfaceMode): void {
  const active = pi.getActiveTools();
  const next = mode === "minimal"
    ? [...new Set([...active.filter((name) => name !== CODEMODE_TOOL), ...DECLARED_TOOLS])]
    : active.filter((name) => name !== CODE_TOOL);
  if (next.length !== active.length || next.some((name) => !active.includes(name))) pi.setActiveTools(next);
}
