import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  fuzzyFilter,
  Input,
  type KeybindingsManager,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { TOOL_CONTROL_ENTRY, TOOL_SELECTION_ENTRY } from "../../lib/events.ts";

export function parseToolSelection(value: unknown): string[] | undefined {
  if (typeof value !== "object" || value === null || !("enabledTools" in value)) return undefined;
  const { enabledTools } = value;
  if (!Array.isArray(enabledTools) || !enabledTools.every((tool) => typeof tool === "string")) return undefined;
  return [...new Set(enabledTools)];
}

export function toggleTool(selection: readonly string[], name: string): string[] {
  return selection.includes(name) ? selection.filter((tool) => tool !== name) : [...selection, name];
}

export function sameToolSelection(left: readonly string[], right: readonly string[]): boolean {
  const rightTools = new Set(right);
  return left.length === rightTools.size && left.every((tool) => rightTools.has(tool));
}

export function activeTools(selection: readonly string[], availableTools: Iterable<string>, requiredTools: Iterable<string>): string[] {
  const available = new Set(availableTools);
  return [...new Set([...selection, ...requiredTools])].filter((tool) => available.has(tool));
}

/** Writes complete 0600 JSON in place of `file`. */
function writePrivateJson(file: string, value: unknown): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

interface CustomEntryLike {
  customType?: string;
  data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function customEntries(ctx: ExtensionContext): CustomEntryLike[] {
  return ctx.sessionManager.getBranch().filter(
    (entry): entry is typeof entry & { customType: string } => entry.type === "custom" && typeof entry.customType === "string",
  );
}

function savedDefaultPath(): string {
  return path.join(getAgentDir(), "tool-selection.json");
}

/** The global default for new branches; without one, Pi's own active tool set stands. */
function loadSavedDefault(): string[] | undefined {
  try {
    return parseToolSelection(JSON.parse(readFileSync(savedDefaultPath(), "utf8")) as unknown);
  } catch {
    return undefined;
  }
}

function saveDefault(selection: readonly string[]): void {
  const file = savedDefaultPath();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writePrivateJson(file, { enabledTools: selection });
}

function branchSelection(ctx: ExtensionContext): string[] | undefined {
  const entries = customEntries(ctx);
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.customType !== TOOL_SELECTION_ENTRY) continue;
    const selection = parseToolSelection(entry.data);
    if (selection) return selection;
  }
  return undefined;
}

function specializedOwner(ctx: ExtensionContext): string | undefined {
  const entries = customEntries(ctx);
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.customType === TOOL_CONTROL_ENTRY) {
      const owner = isRecord(entry.data) ? entry.data.owner : undefined;
      return typeof owner === "string" ? owner : undefined;
    }
    if (entry.customType !== "phi:ugo-state" || !isRecord(entry.data)) continue;
    if (entry.data.active === true) return "Ugo";
    break;
  }
  return undefined;
}

function requiredTools(pi: ExtensionAPI): Set<string> {
  const available = new Set(pi.getAllTools().map((tool) => tool.name));
  const required = new Set<string>();
  if (available.has("present_guidance")) required.add("present_guidance");
  return required;
}

function toolDescription(tool: ToolInfo, required: boolean): string {
  const suffix = required ? " This tool is required by the current workspace or runtime and cannot be disabled here." : "";
  return `${tool.description}${suffix}`;
}

function defaultStatus(selection: readonly string[], savedDefault: readonly string[] | undefined): string {
  if (!savedDefault) return " · no saved default";
  return sameToolSelection(selection, savedDefault) ? " · saved default" : " · differs from saved default";
}

class ToolSelectionComponent implements Component, Focusable {
  private selection: string[];
  private savedDefault: string[] | undefined;
  private readonly tools: ToolInfo[];
  private readonly required: Set<string>;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly search = new Input();
  private readonly onChange: (selection: string[]) => void;
  private readonly onSaveDefault: (selection: string[]) => boolean;
  private readonly requestRender: () => void;
  private readonly onClose: () => void;
  private selectedTool = 0;
  private _focused = false;

  constructor(options: ToolDialogOptions & {
    theme: Theme;
    keybindings: KeybindingsManager;
    requestRender: () => void;
    onClose: () => void;
  }) {
    this.selection = options.selection;
    this.savedDefault = options.savedDefault;
    this.tools = options.tools;
    this.required = options.required;
    this.theme = options.theme;
    this.keybindings = options.keybindings;
    this.onChange = options.onChange;
    this.onSaveDefault = options.onSaveDefault;
    this.requestRender = options.requestRender;
    this.onClose = options.onClose;
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.search.focused = value;
  }

  private filteredTools(): ToolInfo[] {
    const query = this.search.getValue();
    return query ? fuzzyFilter(this.tools, query, (tool) => `${tool.name} ${tool.description}`) : this.tools;
  }

  handleInput(data: string): void {
    const tools = this.filteredTools();
    if (this.keybindings.matches(data, "tui.select.up") || this.keybindings.matches(data, "tui.select.down")) {
      const delta = this.keybindings.matches(data, "tui.select.up") ? -1 : 1;
      if (tools.length > 0) this.selectedTool = (this.selectedTool + delta + tools.length) % tools.length;
    } else if (this.keybindings.matches(data, "tui.select.confirm")) {
      const tool = tools[this.selectedTool];
      if (tool && !this.required.has(tool.name)) {
        this.selection = toggleTool(this.selection, tool.name);
        this.onChange(this.selection);
      }
    } else if (this.keybindings.matches(data, "app.models.save")) {
      if (this.onSaveDefault(this.selection)) this.savedDefault = [...this.selection];
    } else if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.onClose();
      return;
    } else {
      this.search.handleInput(data);
      this.selectedTool = 0;
    }
    this.requestRender();
  }

  render(width: number): string[] {
    const lines: string[] = [];
    lines.push(this.theme.fg("accent", this.theme.bold("Tool Configuration")));
    lines.push(this.theme.fg("muted", `Session branch${defaultStatus(this.selection, this.savedDefault)}`));
    lines.push("");
    lines.push(...this.search.render(width));
    lines.push("");
    const tools = this.filteredTools();
    if (tools.length === 0) {
      lines.push(this.theme.fg("muted", "  No matching tools"));
    } else {
      const maxVisible = 10;
      const start = Math.max(0, Math.min(this.selectedTool - Math.floor(maxVisible / 2), tools.length - maxVisible));
      const end = Math.min(start + maxVisible, tools.length);
      for (let index = start; index < end; index++) {
        const tool = tools[index];
        if (!tool) continue;
        const selected = index === this.selectedTool;
        const cursor = selected ? this.theme.fg("accent", "→ ") : "  ";
        const name = selected ? this.theme.fg("accent", tool.name) : tool.name;
        const status = this.required.has(tool.name)
          ? this.theme.fg("warning", "required")
          : this.selection.includes(tool.name)
            ? this.theme.fg("success", "enabled")
            : this.theme.fg("dim", "disabled");
        lines.push(`${cursor}${name}  ${status}`);
      }
      if (start > 0 || end < tools.length) lines.push(this.theme.fg("dim", `  (${this.selectedTool + 1}/${tools.length})`));
      const selected = tools[this.selectedTool];
      if (selected) {
        lines.push("");
        lines.push(...wrapTextWithAnsi(toolDescription(selected, this.required.has(selected.name)), Math.max(1, width - 4)).map((line) => `  ${this.theme.fg("muted", line)}`));
      }
    }
    lines.push("");
    lines.push(this.theme.fg("dim", `  Type to search · Enter toggles · ${this.keybindings.getKeys("app.models.save").join("/") || "unbound"} save default · Esc closes`));
    return lines.map((line) => truncateToWidth(line, width));
  }

  invalidate(): void {
    this.search.invalidate();
  }
}

interface ToolDialogOptions {
  selection: string[];
  savedDefault: string[] | undefined;
  tools: ToolInfo[];
  required: Set<string>;
  onChange: (selection: string[]) => void;
  onSaveDefault: (selection: string[]) => boolean;
}

export default function toolsExtension(pi: ExtensionAPI): void {
  /**
   * The selection last applied and the tools registered at that time. Between
   * applications, activations Pi makes itself (MCP enabling codemode or
   * tool_search, tool_search loading matches, direct tools registered on
   * connect) stand until the selection changes.
   */
  let applied: { selection: string[]; registered: Set<string> } | undefined;

  function apply(selection: readonly string[]): void {
    const registered = pi.getAllTools().map((tool) => tool.name);
    pi.setActiveTools(activeTools(selection, registered, requiredTools(pi)));
    applied = { selection: [...selection], registered: new Set(registered) };
  }

  /** Applies the branch selection or saved default when it differs from the applied one. */
  function sync(ctx: ExtensionContext): void {
    const selection = specializedOwner(ctx) ? undefined : branchSelection(ctx) ?? loadSavedDefault();
    if (!selection) {
      applied = undefined;
      return;
    }
    if (!applied || !sameToolSelection(selection, applied.selection)) {
      apply(selection);
      return;
    }
    // Selected tools registered since then, such as MCP tools of a server that connected later.
    const known = applied.registered;
    const registered = pi.getAllTools().map((tool) => tool.name).filter((name) => !known.has(name));
    for (const name of registered) known.add(name);
    const selected = registered.filter((name) => selection.includes(name));
    if (selected.length > 0) pi.setActiveTools([...new Set([...pi.getActiveTools(), ...selected])]);
  }

  function reset(ctx: ExtensionContext): void {
    applied = undefined;
    sync(ctx);
  }

  pi.registerCommand("tools", {
    description: "Interactively enable or disable tools",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      if (!ctx.hasUI || ctx.mode !== "tui") {
        ctx.ui.notify("/tools requires Pi's interactive TUI", "error");
        return;
      }
      const owner = specializedOwner(ctx);
      if (owner) {
        ctx.ui.notify(`Tools are currently controlled by ${owner}.`, "warning");
        return;
      }

      const savedDefault = loadSavedDefault();
      const required = requiredTools(pi);
      const options: ToolDialogOptions = {
        // The actual active tools, including those Pi activated since the selection was applied.
        selection: pi.getActiveTools().filter((name) => !required.has(name)),
        savedDefault,
        // Hidden tools are withdrawn registrations; Pi never activates them.
        tools: pi.getAllTools().filter((tool) => tool.exposure !== "hidden").sort((left, right) => left.name.localeCompare(right.name)),
        required,
        onChange: (selection) => {
          pi.appendEntry(TOOL_SELECTION_ENTRY, { enabledTools: selection });
          apply(selection);
        },
        onSaveDefault: (selection) => {
          try {
            saveDefault(selection);
            ctx.ui.notify(`Saved default tool selection to ${savedDefaultPath()}`, "info");
            return true;
          } catch (error) {
            ctx.ui.notify(`Could not save default tool selection: ${error instanceof Error ? error.message : String(error)}`, "error");
            return false;
          }
        },
      };
      await ctx.ui.custom<void>((tui, theme, keybindings, done) => new ToolSelectionComponent({
        ...options,
        theme,
        keybindings,
        requestRender: () => tui.requestRender(),
        onClose: () => done(undefined),
      }));
    },
  });

  pi.on("session_start", async (_event, ctx) => reset(ctx));
  pi.on("session_tree", async (_event, ctx) => reset(ctx));
  // Picks up saved-default changes from other sessions and the end of Ugo control.
  pi.on("input", async (_event, ctx) => sync(ctx));
}
