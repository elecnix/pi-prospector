/**
 * tool-batching — how much work a session asked for at once.
 *
 * An agent batches in two ways. It can issue several tool calls in one step,
 * which the host may run together, or it can chain several commands in one
 * shell call. One session-anchored metric node per session counts both: steps
 * by how many calls each issued, and shell calls by how many statements each
 * ran. A session that made no tool call gets a zero measure, so a rate keeps
 * its denominator.
 *
 * A step is the provider's response, read from the provider message id, so a
 * Claude Code response split over several rows counts once. Deterministic, no
 * LLM, and it proposes nothing.
 */

import type {
	Analyzer,
	AnalyzerDef,
	AnalyzerPlanContext,
	AnalyzerRunContext,
	AnalyzerVersion,
	AnalysisResult,
	AnalysisUnit,
	MessageRow,
	PromptVersion,
	SourceRef,
} from "../../types.js";
import { computeConfigHash, shortHash } from "../../input-hash.js";
import { EDGE_KINDS, REF_KINDS } from "../../edge-kinds.js";
import { Type, type Static } from "typebox";
import { DEFAULT_TOOL_BATCHING_CONFIG, type ToolBatchingConfig } from "./config.js";
import { CALLS_PER_STEP, HOUR_BUCKET, SHELL_BATCHING, measureToolBatching } from "./detect.js";

/** The properties a tool-batching node carries in its `contentJson`. */
export const TOOL_BATCHING_PROPERTIES = Type.Object({
	session_id: Type.String(),
	steps_with_tools: Type.Number(),
	tool_calls: Type.Number(),
	multi_call_steps: Type.Number(),
	max_calls_per_step: Type.Number(),
	steps_from_row: Type.Number(),
	calls_per_step: CALLS_PER_STEP,
	shell: SHELL_BATCHING,
	by_hour: Type.Record(Type.String(), HOUR_BUCKET),
});
export type ToolBatchingProperties = Static<typeof TOOL_BATCHING_PROPERTIES>;

export const TOOL_BATCHING_DEF: AnalyzerDef = {
	id: "tool-batching",
	label: "Tool Batching (deterministic)",
	description:
		"Counts how much work each step asked for: tool calls per step, and statements per shell call, split on `&&`, `||`, `;`, a background `&` and newlines. A Claude Code response written as several rows counts as one step. A session with no tool call gets a zero measure. Deterministic, no LLM; it proposes nothing.",
	anchorSpan: "full_session",
	dependencies: [],
	outputSchema: TOOL_BATCHING_PROPERTIES,
};

export const TOOL_BATCHING_VERSION: AnalyzerVersion = {
	analyzerId: TOOL_BATCHING_DEF.id,
	// 1.0: calls per step and statements per shell call.
	// 1.1: the same counts split by UTC hour, so each call lands on its own day.
	major: 1,
	minor: 1,
	implementationKind: "deterministic",
	codeRef: "src/analyze/analyzers/tool-batching/index.ts",
};

function resolveConfig(raw: unknown): ToolBatchingConfig {
	return { ...DEFAULT_TOOL_BATCHING_CONFIG, ...((raw as Partial<ToolBatchingConfig> | null | undefined) ?? {}) };
}

/** Fingerprint of what the measure reads: ids, roles, response ids and calls. */
function toolBatchingFingerprint(messages: readonly MessageRow[]): string {
	return shortHash(
		messages
			.map((m) => [m.id, m.role, m.provider_message_id ?? "", m.tool_calls ? shortHash(m.tool_calls) : "", m.timestamp ?? ""].join(":"))
			.join("\n"),
	);
}

export const toolBatchingAnalyzer: Analyzer = {
	def: TOOL_BATCHING_DEF,
	version: TOOL_BATCHING_VERSION,
	prompts: {} as Record<string, PromptVersion>,
	defaultConfig: {
		id: "",
		analyzerId: TOOL_BATCHING_DEF.id,
		configHash: computeConfigHash(DEFAULT_TOOL_BATCHING_CONFIG),
		configJson: DEFAULT_TOOL_BATCHING_CONFIG as unknown as Record<string, unknown>,
		label: "default",
	},

	plan(ctx: AnalyzerPlanContext): AnalysisUnit[] {
		if (ctx.messages.length === 0) return [];
		const sources: SourceRef[] = [{ kind: "session", id: ctx.sessionId }];
		return [
			{
				sources,
				sourceSetHash: shortHash(`tool-batching(${ctx.sessionId}|${toolBatchingFingerprint(ctx.messages)})`),
				anchorKind: "session" as const,
				anchorRef: ctx.sessionId,
			},
		];
	},

	async analyze(_unit: AnalysisUnit, ctx: AnalyzerRunContext): Promise<AnalysisResult> {
		const config = resolveConfig(ctx.config.configJson);
		const messages = await ctx.getSessionMessages(ctx.sessionId);
		const properties: ToolBatchingProperties = { session_id: ctx.sessionId, ...measureToolBatching(messages, config) };
		return {
			nodeKind: "metric",
			contentJson: properties as unknown as Record<string, unknown>,
			anchorKind: "session",
			anchorRef: ctx.sessionId,
			edges: [{ toRefKind: REF_KINDS.SESSION, toRefId: ctx.sessionId, edgeKind: EDGE_KINDS.ANCHORS, ordinal: 0 }],
		};
	},
};
