// Session controls: /tools, self_compact, the memory prompt section and the prompt after an unrecovered error.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import errorPrompt from "./error-prompt.ts";
import memory from "./memory.ts";
import selfCompact from "./self-compact.ts";
import tools from "./tools.ts";

export default function session(pi: ExtensionAPI): void {
  tools(pi);
  selfCompact(pi);
  errorPrompt(pi);
  memory(pi);
}
