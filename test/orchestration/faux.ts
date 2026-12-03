// Pi extension for real-Pi tests: provider `fx`, model `one`, answering in process.
// The retrospective prompt gets "everything was ok"; any other prompt "reply: <its last line>".
import { fauxAssistantMessage, fauxProvider, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function lastUserText(context: TranscriptContext): string {
  const message = context.messages.findLast((candidate) => candidate.role === "user");
  if (!message) return "";
  return typeof message.content === "string" ? message.content
    : message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
}

export default function faux(pi: ExtensionAPI): void {
  const provider = fauxProvider({ provider: "fx", models: [{ id: "one" }], tokensPerSecond: 1_000_000 });
  provider.setResponses(Array.from({ length: 100 }, () => (context: TranscriptContext) => {
    const text = lastUserText(context);
    if (text.startsWith("The main result has already been saved")) return fauxAssistantMessage("everything was ok");
    return fauxAssistantMessage(`reply: ${text.trim().split("\n").at(-1)}`);
  }));
  pi.registerProvider(provider.provider);
}
