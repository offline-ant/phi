// Interface conveniences: `#` prompt snippets, a plain working text, /cwd, /vim and /copy-quote.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import copyQuote from "./copy-quote/index.ts";
import cwd from "./cwd.ts";
import { SNIPPETS } from "./snippets.ts";
import vim from "./vim.ts";

export default function ui(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    // The working status without a spinner.
    ctx.ui.setWorkingMessage("Working...");
    ctx.ui.setWorkingIndicator({ frames: [] });
    // `#key` completes to a prompt snippet.
    ctx.ui.addAutocompleteProvider((current) => ({
      triggerCharacters: ["#"],
      async getSuggestions(lines, cursorLine, cursorCol, options) {
        const query = (lines[cursorLine] ?? "").slice(0, cursorCol).match(/(?:^|[ \t])#([^\s#]*)$/)?.[1];
        if (query === undefined) return current.getSuggestions(lines, cursorLine, cursorCol, options);
        const items = SNIPPETS.filter((snippet) => snippet.key.startsWith(query.toLowerCase())).map((snippet) => ({
          value: snippet.value,
          label: `#${snippet.key}`,
          description: snippet.description,
        }));
        if (items.length === 0) return current.getSuggestions(lines, cursorLine, cursorCol, options);
        return { prefix: `#${query}`, items };
      },
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
      },
      shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
        return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
      },
    }));
  });
  cwd(pi);
  vim(pi);
  copyQuote(pi);
}
