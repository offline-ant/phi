// The `ask` tool: questions the model asks the user, answered in one TUI form.
import type { ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { FORK_EVENT, type ForkRequest } from "../../lib/events.ts";
import { askWithForm } from "./form.ts";
import { type AskForkLauncher, AskParamsSchema, formatResult, type QuestionResult } from "./question.ts";

interface AskDetails {
	results: QuestionResult[];
	cancelled: boolean;
}

/** The entry before the assistant message that made tool call `toolCallId`: a fork's branch ends there. */
export function preToolCallLeafId(sessionManager: Pick<SessionManager, "getBranch">, toolName: string, toolCallId: string): string | null {
	const branch = sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		if (entry.message.content.some((item) => item.type === "toolCall" && item.id === toolCallId && item.name === toolName)) {
			return entry.parentId ?? null;
		}
	}
	throw new Error(`Could not identify ${toolName} tool call ${toolCallId} in the current session branch; refusing to fork an unmatched transcript.`);
}

export default function askExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ask",
		label: "Ask",
		// Questions belong to the model's own tool call: its transcript position anchors discussion forks.
		exposure: "model-only",
		description:
			"Ask the user interactive multiple-choice or free-form questions when a required preference, approval, or decision is missing. Returns answers keyed by question id; unanswered questions, cancellation and non-interactive use are reported explicitly.",
		parameters: AskParamsSchema,
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			if (!ctx.hasUI || ctx.mode !== "tui") {
				return {
					content: [{ type: "text" as const, text: "Ask tool requires Pi's interactive TUI." }],
					details: { results: [], cancelled: true } satisfies AskDetails,
				};
			}
			// Forks open in a new hc terminal through orchestration; elsewhere the option is absent.
			const launchFork: AskForkLauncher | undefined = process.env.HC_TERMINAL_ID
				? (prompt) => {
					const request: ForkRequest = { prompt, branchFromId: preToolCallLeafId(ctx.sessionManager, "ask", toolCallId), ctx, signal };
					pi.events.emit(FORK_EVENT, request);
					if (!request.result) throw new Error("Forks need phi's orchestration extension.");
					return request.result;
				}
				: undefined;
			const questions = params.questions.map((question, index) => ({
				...question,
				id: question.id ?? `question_${index + 1}`,
			}));
			const results = await askWithForm(questions, launchFork, ctx);
			if (!results) {
				return {
					content: [{ type: "text" as const, text: "User cancelled the ask dialog." }],
					details: { results: [], cancelled: true } satisfies AskDetails,
				};
			}
			return {
				content: [{ type: "text" as const, text: `User answers:\n${results.map(formatResult).join("\n")}` }],
				details: { results, cancelled: false } satisfies AskDetails,
			};
		},
	});
}
