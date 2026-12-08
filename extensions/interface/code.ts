// `code`: Pi's codemode under its own name, declaring only itself and bash; scripts reach every other tool by name.
import { join } from "node:path";
import {
  createCodemodeExtension,
  getDocsPath,
  type ExtensionAPI,
  type ExtensionToolContext,
  type ToolDefinition,
  type ToolLoadout,
  type ToolLoadoutChanges,
} from "@earendil-works/pi-coding-agent";

/** What scripts can do, in place of Pi's codemode description. */
const DESCRIPTION = [
  "Run JavaScript in a QuickJS sandbox. The input is raw source, run as an async function body (top-level await and return work); there is no Node, file system, network or timers.",
  "- `await tools.<name>(args)` runs a tool. It resolves to a string, or to an object when the tool declares one (also on failure, so check its fields); otherwise a failure rejects with an Error. Calls still running when the script ends are cancelled.",
  "- `return`, `text()`, `console.log()` and `image()` add output. `image(await tools.read({path}))` shows an image file. `store(key, value)` and `load(key)` keep JSON values across calls. An optional first line `// @options: {\"max_output_tokens\": 10000, \"timeout_ms\": 60000}` sets limits.",
  `- \`await describeTool(name)\` returns a tool's docs as a string. \`models\` runs classifiers and image models (${join(getDocsPath(), "codemode.md")}).`,
].join("\n");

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
 * changes: every declared tool except bash is hidden; the description is {@link DESCRIPTION} and
 * the callable tools by script name, instead of Pi's text and their declarations; `describeTool()` shows descriptions without prompt guidelines,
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
  return {
    ...tool,
    name: CODE_TOOL,
    label: CODE_TOOL,
    prepareLoadout: presentLoadout,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      let terminate = false;
      const result = await tool.execute(toolCallId, params, signal, onUpdate, scriptContext(ctx, () => { terminate = true; }));
      // A failed script must not end the run: the model has to see the failure.
      return terminate && !result.isError ? { ...result, terminate: true } : result;
    },
  };
}

function presentLoadout(loadout: ToolLoadout): ToolLoadoutChanges {
  // Script tools are model-only, so neither code nor codemode is callable.
  // Listed as scripts call them: an MCP tool `dev-search` is `tools.dev_search` (`tools.dev-search` is a subtraction).
  const listed = loadout.callable.filter((tool) => loadout.getExposure(tool.name) !== "deferred");
  const names = listed.map((tool) => scriptName(tool.name));
  // outputSchema is JSON Schema, typed only as object.
  const objects = listed.filter((tool) => (tool.outputSchema as { type?: unknown } | undefined)?.type === "object").map((tool) => scriptName(tool.name));
  const deferred = loadout.registered.some((tool) => loadout.getExposure(tool.name) === "deferred");
  const listing = [
    `Tools: ${names.join(", ")}.`,
    ...(objects.length ? [`Return objects: ${objects.join(", ")}.`] : []),
    ...(deferred ? ["`await searchTools(query)` finds MCP tools, which are not listed."] : []),
  ].join(" ");
  return {
    descriptions: { [CODE_TOOL]: `${DESCRIPTION}\n\n${listing}` },
    // Model-only tools are not callable, so hiding them removes them.
    hiddenDeclarations: loadout.declared.map((tool) => tool.name).filter((name) => !DECLARED_TOOLS.includes(name)),
  };
}

/** A tool's name as a script identifier, as Pi's codemode maps it: other characters become `_`. */
function scriptName(name: string): string {
  return name.replace(/[^A-Za-z0-9_$]/g, "_");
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
