import type { AgentToolResult, KeybindingHints, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

/** Tool arguments as text, without JSON-escaping multiline strings. */
export function renderCall(name: string, args: Record<string, unknown>): Text {
  const lines = [`${name}(`];
  for (const [key, value] of Object.entries(args ?? {})) {
    if (typeof value === "string") {
      const parts = value.replace(/\r\n/g, "\n").split("\n");
      lines.push(...parts.length > 1 ? [`  ${key}:`, ...parts.map((line) => `    ${line}`)] : [`  ${key}: ${value}`]);
    } else lines.push(`  ${key}: ${JSON.stringify(value) ?? String(value)}`);
  }
  lines.push(")");
  return new Text(lines.join("\n"), 0, 0);
}

/** A worker result, with its user-only recovery command (details only, never model content). */
export function renderWorkerResult(result: AgentToolResult<unknown>, { expanded }: ToolRenderResultOptions, theme: Theme, context: Pick<KeybindingHints, "keyHint">): Text {
  const details = result.details as { sessionCommand?: unknown } | undefined;
  const command = typeof details?.sessionCommand === "string" ? details.sessionCommand : undefined;
  const lines = result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n").split("\n");
  const shown = expanded ? lines : lines.slice(0, 10);
  const parts = command ? [theme.fg("muted", `User-only recovery command (not sent to model):\n${command}`)] : [];
  parts.push(shown.map((line) => theme.fg("toolOutput", line)).join("\n"));
  if (lines.length > shown.length) {
    parts.push(theme.fg("muted", `... (${lines.length - shown.length} more lines, `) + context.keyHint("app.tools.expand", "to expand") + theme.fg("muted", ")"));
  }
  return new Text(parts.join("\n\n"), 0, 0);
}
