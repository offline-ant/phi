// Core bash with the default timeout and lint feedback for changed literal paths.
import { getAgentDir, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { JsonObject } from "@earendil-works/pi-ai";
import { Type, type TObject } from "typebox";
import { bashToolDefinition } from "../../lib/bash-tool.ts";
import { changedFiles, snapshotFiles } from "./file-changes.ts";
import { formatLintWarnings, lintWarningSchema, type FileLinter } from "./lints.ts";

export default function bashExtension(pi: ExtensionAPI, lint: FileLinter): void {
  const base = bashToolDefinition(process.cwd());
  pi.registerTool({
    ...base,
    // The upstream bash schema is an object. Keep its stdout contract and add only diagnostics.
    outputSchema: Type.Object({
      ...(base.outputSchema as TObject).properties,
      lintWarnings: Type.Optional(Type.Array(lintWarningSchema)),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      // Shell settings follow the session's cwd and trust, as Pi's own bash does.
      const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
      const commandPrefix = settings.getShellCommandPrefix();
      const before = snapshotFiles(params.command, ctx.cwd);
      const result = await bashToolDefinition(ctx.cwd, {
        shellPath: settings.getShellPath(),
        commandPrefix,
      }).execute(toolCallId, params, signal, onUpdate, ctx);
      const warnings = changedFiles(before).flatMap((file) => lint(file, file));
      if (warnings.length === 0) return result;
      return {
        ...result,
        content: [...result.content, { type: "text", text: formatLintWarnings(warnings) }],
        details: { ...result.details, lintWarnings: warnings },
        // A completed upstream bash call always returns an object, also on a nonzero exit.
        structuredContent: { ...(result.structuredContent as JsonObject), lintWarnings: warnings },
      };
    },
  });
}
