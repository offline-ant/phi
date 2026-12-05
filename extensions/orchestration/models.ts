// Ranked worker models (`/delegate-models`) and the codemode exposure toggle (`/codemode-delegate`),
// both saved globally in Pi's agent directory and read again before each prompt.
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Model = NonNullable<ExtensionContext["model"]>;
/** Worker models from weakest to strongest; the first model has rank `firstRank`. */
export type ModelLadder = { readonly firstRank: number; readonly models: readonly string[] };

export const modelLabel = (model: Pick<Model, "provider" | "id">): string => `${model.provider}/${model.id}`;

export function formatLadder(ladder: ModelLadder): string {
  return ladder.models.map((id, index) => `${ladder.firstRank + index}: ${id}`).join(", ");
}

export const lastRank = (ladder: ModelLadder): number => ladder.firstRank + ladder.models.length - 1;

/** Pi's CLI arguments selecting exactly this model and thinking level. */
export function modelCliArgs(model: { provider: string; id: string } | undefined, thinkingLevel: string): string[] {
  if (!model) throw new Error("This session has no selected model; cannot start a child Pi.");
  // Pi reads a provider prefix in the id as provider syntax even with --provider.
  if (model.id.toLowerCase().startsWith(`${model.provider.toLowerCase()}/`)) {
    throw new Error(`Cannot start ${model.provider}/${model.id}: Pi's CLI reads the id's provider prefix ambiguously.`);
  }
  return ["--provider", model.provider, "--model", model.id, "--thinking", thinkingLevel];
}

function writePrivateJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function parseLadder(firstRank: unknown, value: unknown): ModelLadder {
  if (!Number.isSafeInteger(firstRank)) throw new Error("The first rank must be an integer.");
  if (!Array.isArray(value) || value.length === 0) throw new Error("Choose one or more distinct models.");
  const models: string[] = [];
  for (const id of value as unknown[]) {
    const slash = typeof id === "string" ? id.indexOf("/") : -1;
    if (typeof id !== "string" || slash <= 0 || slash === id.length - 1 || /\s/.test(id)) {
      throw new Error("Models must be exact provider/model identifiers.");
    }
    modelCliArgs({ provider: id.slice(0, slash), id: id.slice(slash + 1) }, "off");
    models.push(id);
  }
  if (new Set(models).size !== models.length) throw new Error("Choose one or more distinct models.");
  return { firstRank: firstRank as number, models };
}

/** The caller's model without a rank; else the first available model at that rank or above. */
export function resolveModel(ctx: ExtensionContext, ladder: ModelLadder | null, rank?: number): Model {
  if (rank === undefined) {
    if (!ctx.model) throw new Error("This session has no selected model.");
    return ctx.model;
  }
  if (!ladder) throw new Error("Ranked workers are disabled. Configure a list with /delegate-models.");
  if (!Number.isInteger(rank) || rank < ladder.firstRank || rank > lastRank(ladder)) {
    throw new Error(`Worker rank must be an integer from ${ladder.firstRank} to ${lastRank(ladder)}.`);
  }
  const candidates = ladder.models.slice(rank - ladder.firstRank);
  const available = new Map(ctx.modelRegistry.getAvailable().map((model) => [modelLabel(model), model]));
  for (const id of candidates) {
    const model = available.get(id);
    if (model) return model;
  }
  throw new Error(`No worker model available at rank ${rank} or above: ${candidates.join(", ")}.`);
}

function notify(pi: ExtensionAPI, ctx: ExtensionContext, customType: string, text: string): void {
  if (ctx.hasUI) ctx.ui.notify(text, "info");
  else pi.sendMessage({ customType, content: text, display: true });
}

/** `/delegate-models`; `changed` runs whenever the saved ladder differs from the last one read. */
export function createModelLadder(pi: ExtensionAPI, changed: (ladder: ModelLadder | null) => void) {
  const file = path.join(getAgentDir(), "delegate-models.json");
  let ladder: ModelLadder | null = null;
  let lastError: string | undefined;

  function refresh(ctx: ExtensionContext): void {
    let next: ModelLadder | null = null;
    let error: string | undefined;
    try {
      const data: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!data || typeof data !== "object" || !("models" in data)) throw new Error("Expected { firstRank?: integer, models: [provider/model, ...] }.");
      next = parseLadder("firstRank" in data ? data.firstRank : 0, data.models);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
        error = `Ranked workers disabled: invalid ${file}: ${cause instanceof Error ? cause.message : String(cause)}`;
      }
    }
    if (JSON.stringify(ladder) !== JSON.stringify(next)) {
      ladder = next;
      changed(ladder);
    }
    if (error && error !== lastError) ctx.ui.notify(error, "error");
    lastError = error;
  }

  function report(ctx: ExtensionContext): void {
    notify(pi, ctx, "phi:delegate-models", lastError ?? (ladder
      ? `Worker model ranks: ${formatLadder(ladder)}. Omit rank to inherit the caller's model. Saved in ${file}.`
      : "Ranked workers disabled: do and delegate have no rank parameter."));
  }

  async function pick(ctx: ExtensionCommandContext): Promise<ModelLadder | null | undefined> {
    const firstRank = ladder?.firstRank ?? 0;
    const choice = await ctx.ui.select(ladder ? `Worker models: ${formatLadder(ladder)}` : "Ranked workers: disabled",
      ["Disabled", "Choose model ladder"], { signal: ctx.signal });
    if (choice === undefined) return undefined;
    if (choice === "Disabled") return null;
    let remaining = [...new Set(ctx.modelRegistry.getAvailable().map(modelLabel))].sort();
    if (!remaining.length) throw new Error("No models available. Pass exact IDs to /delegate-models to rank models that are not available now.");
    const selected: string[] = [];
    for (;;) {
      const next = await ctx.ui.select(`Model for rank ${firstRank + selected.length} (weakest first)`,
        selected.length ? ["Save ladder", ...remaining] : remaining, { signal: ctx.signal });
      if (next === undefined) return undefined;
      if (next === "Save ladder") return parseLadder(firstRank, selected);
      selected.push(next);
      remaining = remaining.filter((id) => id !== next);
    }
  }

  pi.registerCommand("delegate-models", {
    description: "Rank worker models weakest first after an optional integer first rank (default 0); off disables ranks; status shows them",
    getArgumentCompletions: (prefix) => ["off", "status"].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
    async handler(args, ctx) {
      refresh(ctx);
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 1 && tokens[0] === "status") return report(ctx);
      let next: ModelLadder | null | undefined;
      if (tokens.length === 1 && tokens[0] === "off") next = null;
      else if (tokens.length > 0) next = /^[+-]?\d+$/.test(tokens[0]) ? parseLadder(Number(tokens[0]), tokens.slice(1)) : parseLadder(0, tokens);
      else if (ctx.hasUI) next = await pick(ctx);
      else throw new Error("Usage: /delegate-models [off|status|[first-rank] provider/model ...]");
      if (next === undefined) return;
      if (next === null) fs.rmSync(file, { force: true });
      else writePrivateJson(file, next);
      refresh(ctx);
      report(ctx);
    },
  });
  pi.on("session_start", async (_event, ctx) => refresh(ctx));
  pi.on("input", async (_event, ctx) => { refresh(ctx); });

  return {
    resolve(ctx: ExtensionContext, rank?: number): Model {
      if (rank !== undefined) {
        refresh(ctx);
        if (lastError) throw new Error(lastError);
      }
      return resolveModel(ctx, ladder, rank);
    },
  };
}

/** `/codemode-delegate`: codemode scripts may call the worker tools unless disabled; `changed` gets the new setting. */
export function createCodemodeToggle(pi: ExtensionAPI, changed: (enabled: boolean) => void): { refresh(ctx: ExtensionContext): boolean } {
  const file = path.join(getAgentDir(), "codemode-delegate.json");
  let enabled = true;
  let lastError: string | undefined;

  function refresh(ctx: ExtensionContext): boolean {
    let next = true;
    let error: string | undefined;
    try {
      const data: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!data || typeof data !== "object" || !("enabled" in data) || typeof data.enabled !== "boolean") throw new Error("Expected { enabled: false }; remove the file to enable.");
      next = data.enabled;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
        next = false;
        error = `Codemode delegation disabled: invalid ${file}: ${cause instanceof Error ? cause.message : String(cause)}`;
      }
    }
    if (next !== enabled) {
      enabled = next;
      changed(enabled);
    }
    if (error && error !== lastError) ctx.ui.notify(error, "error");
    lastError = error;
    return enabled;
  }

  pi.registerCommand("codemode-delegate", {
    description: "Toggle whether codemode scripts may call do, microdo and delegate, or set on/off/status (saved globally; on by default)",
    getArgumentCompletions: (prefix) => ["on", "off", "status"].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
    async handler(args, ctx) {
      refresh(ctx);
      const choice = args.trim();
      if (!["", "on", "off", "status"].includes(choice)) throw new Error("Usage: /codemode-delegate [on|off|status]");
      if (choice !== "status") {
        const next = choice === "" ? !enabled : choice === "on";
        if (next) fs.rmSync(file, { force: true });
        else writePrivateJson(file, { enabled: false });
        refresh(ctx);
      }
      notify(pi, ctx, "phi:codemode-delegate", lastError ?? (enabled
        ? "Codemode delegation enabled: scripts may call the worker tools (the default)."
        : `Codemode delegation disabled: the worker tools are model-only. Saved in ${file}.`));
    },
  });
  pi.on("session_start", async (_event, ctx) => { refresh(ctx); });
  pi.on("input", async (_event, ctx) => { refresh(ctx); });
  return { refresh };
}
