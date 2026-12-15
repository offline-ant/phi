// Project context: AGENTS.d/ auto-loading, hypno-toad reminders and /init-agents-md.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import agentsD from "./agents-d.ts";
import hypnoToad from "./hypno-toad.ts";
import initAgentsMd from "./init-agents-md.ts";

export default function context(pi: ExtensionAPI): void {
  agentsD(pi);
  hypnoToad(pi);
  initAgentsMd(pi);
}
