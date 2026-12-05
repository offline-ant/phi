// `code`: Pi's codemode under its own name, declaring only itself and bash; scripts reach every other tool by name.
import {
  createCodemodeExtension,
  type ExtensionAPI,
  type ExtensionToolContext,
  type ToolDefinition,
  type ToolLoadout,
  type ToolLoadoutChanges,
} from "@earendil-works/pi-coding-agent";

/**
 * The script tool's name. Pi has no command-line option to turn off its built-in `codemode`, which
 * the full interface uses; an extension tool of that name would replace it with a startup warning.
 */
export const CODE_TOOL = "code";
/** Pi's built-in script tool, inactive in the minimal interface. */
export const CODEMODE_TOOL = "codemode";

/** Tools the minimal interface declares to the model. */
export const DECLARED_TOOLS: readonly string[] = ["bash", CODE_TOOL];

/**
 * Registers Pi's own codemode as {@link CODE_TOOL}, model-only and inactive by default, with these
 * changes: every declared tool except bash is hidden; the description lists the callable tools by
 * name instead of declaring them; `describeTool()` shows descriptions without prompt guidelines,
 * which are rules for the full interface; and a nested result that ends the run (such as
 * `self_compact`) ends it after the script.
 */
export default function code(pi: ExtensionAPI): void {
  // createCodemodeExtension reads guidelines through getAllTools and registers through registerTool.
  const api = new Proxy(pi, {
    get(target, key) {
      if (key === "registerTool") return (tool: ToolDefinition) => target.registerTool(present(tool));
      if (key === "getAllTools") return () => target.getAllTools().map((tool) => ({ ...tool, promptGuidelines: [] }));
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  createCodemodeExtension({ mode: "only", inlineBudget: 0 })(api);
}

function present(tool: ToolDefinition): ToolDefinition {
  const prepare = tool.prepareLoadout;
  if (!prepare) throw new Error("Pi's codemode no longer defines prepareLoadout; the minimal interface needs it to hide tools.");
  return {
    ...tool,
    name: CODE_TOOL,
    label: CODE_TOOL,
    prepareLoadout: (loadout) => presentLoadout(loadout, prepare(loadout)),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      let terminate = false;
      const result = await tool.execute(toolCallId, params, signal, onUpdate, scriptContext(ctx, () => { terminate = true; }));
      // A failed script must not end the run: the model has to see the failure.
      return terminate && !result.isError ? { ...result, terminate: true } : result;
    },
  };
}

const NESTED_TOOLS = "\n\nNested tools:";

function presentLoadout(loadout: ToolLoadout, changes: ToolLoadoutChanges | undefined): ToolLoadoutChanges {
  // Pi's codemode names its own description entry by its own name.
  const base = changes?.descriptions?.[CODEMODE_TOOL];
  if (base === undefined) throw new Error("Pi's codemode returned no description of itself.");
  const end = base.indexOf(NESTED_TOOLS);
  // Script tools are model-only, so neither code nor codemode is callable.
  const names = loadout.callable.filter((tool) => loadout.getExposure(tool.name) !== "deferred").map((tool) => tool.name);
  const listing = names.length === 0
    ? "Find tools with `searchTools()`."
    : `Tools: ${names.join(", ")}. Before a tool's first use, read its description, arguments and result with \`await describeTool(name)\`. \`searchTools()\` finds tools that are not listed, such as MCP tools.`;
  return {
    descriptions: { [CODE_TOOL]: `${end < 0 ? base : base.slice(0, end)}\n\n${listing}` },
    // Model-only tools are not callable, so hiding them removes them.
    hiddenDeclarations: loadout.declared.map((tool) => tool.name).filter((name) => !DECLARED_TOOLS.includes(name)),
  };
}

/** The script's context, whose nested results that end the run call `ended`. */
function scriptContext(ctx: ExtensionToolContext, ended: () => void): ExtensionToolContext {
  const executeTool: ExtensionToolContext["executeTool"] = async (name, args, options) => {
    const outcome = await ctx.executeTool(name, args, options);
    if (outcome.result.terminate === true && !outcome.isError) ended();
    return outcome;
  };
  // The context's fields are lazy getters; a prototype link keeps them lazy while executeTool changes.
  return Object.create(ctx, { executeTool: { value: executeTool } }) as ExtensionToolContext;
}
