// Session controls: /tools, prompt_history, self_compact and the prompt after an unrecovered error.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import errorPrompt from "./error-prompt.ts";
import promptHistory from "./prompt-history.ts";
import selfCompact from "./self-compact.ts";
import tools from "./tools.ts";

export default function session(pi: ExtensionAPI): void {
  tools(pi);
  promptHistory(pi);
  selfCompact(pi);
  errorPrompt(pi);
}
