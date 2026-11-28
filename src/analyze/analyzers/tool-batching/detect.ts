/**
 * How much work a session batched: tool calls per step, and statements per
 * shell call. Pure: rows in, counts out.
 */

import { Type, type Static } from "typebox";
import type { MessageRow } from "../../types.js";
import { buildToolStream, toolSteps } from "../../tool-stream.js";
import { pipelinePrograms, shellStatements } from "../../shell-statements.js";
import type { ToolBatchingConfig } from "./config.js";

/** Steps by how many tool calls each issued. Fixed buckets, so sessions add up. */
export const CALLS_PER_STEP = Type.Object({
	one: Type.Number(),
	two: Type.Number(),
	three: Type.Number(),
	four: Type.Number(),
	five_or_more: Type.Number(),
});

/** Shell calls by how many statements each ran. */
export const STATEMENTS_PER_CALL = Type.Object({
	one: Type.Number(),
	two: Type.Number(),
	three_to_five: Type.Number(),
	six_or_more: Type.Number(),
});

export const SHELL_BATCHING = Type.Object({
	/** Shell calls that carried a command. */
	calls: Type.Number(),
	/** Statements across those calls. */
	statements: Type.Number(),
	/** Pipeline programs across those calls: a statement with one pipe counts two. */
	programs: Type.Number(),
	/** Shell calls that ran more than one statement. */
	multi_statement_calls: Type.Number(),
	/** Steps that issued at least one shell call. */
	steps_with_shell: Type.Number(),
	/** Steps that issued more than one shell call. */
	multi_shell_steps: Type.Number(),
	statements_per_call: STATEMENTS_PER_CALL,
});

export const TOOL_BATCHING_MEASURE = Type.Object({
	/** Steps that issued at least one tool call. */
	steps_with_tools: Type.Number(),
	/** Tool calls across those steps. */
	tool_calls: Type.Number(),
	/** Steps that issued more than one tool call. */
	multi_call_steps: Type.Number(),
	/** The most tool calls one step issued, or 0. */
	max_calls_per_step: Type.Number(),
	/**
	 * Steps read from the row because the row recorded no provider message id.
	 * A Claude Code session synced before that id was stored has only these, and
	 * its batch sizes are unknown rather than one.
	 */
	steps_from_row: Type.Number(),
	calls_per_step: CALLS_PER_STEP,
	shell: SHELL_BATCHING,
});
export type ToolBatchingMeasure = Static<typeof TOOL_BATCHING_MEASURE>;

/** Measure a session's batching from its rows. */
export function measureToolBatching(messages: readonly MessageRow[], config: ToolBatchingConfig): ToolBatchingMeasure {
	const shellNames = new Set(config.shellToolNames.map((n) => n.toLowerCase()));
	const steps = toolSteps(buildToolStream([...messages]).invocations);
	const rowsWithoutStepId = new Set(messages.filter((r) => r.provider_message_id == null).map((r) => r.id));
	const m: ToolBatchingMeasure = {
		steps_with_tools: steps.length,
		tool_calls: 0,
		multi_call_steps: 0,
		max_calls_per_step: 0,
		steps_from_row: steps.filter((s) => s.invocations.every((inv) => rowsWithoutStepId.has(inv.messageId))).length,
		calls_per_step: { one: 0, two: 0, three: 0, four: 0, five_or_more: 0 },
		shell: {
			calls: 0,
			statements: 0,
			programs: 0,
			multi_statement_calls: 0,
			steps_with_shell: 0,
			multi_shell_steps: 0,
			statements_per_call: { one: 0, two: 0, three_to_five: 0, six_or_more: 0 },
		},
	};

	for (const step of steps) {
		const n = step.invocations.length;
		m.tool_calls += n;
		if (n > 1) m.multi_call_steps++;
		m.max_calls_per_step = Math.max(m.max_calls_per_step, n);
		const bucket = (["one", "two", "three", "four"] as const)[n - 1] ?? "five_or_more";
		m.calls_per_step[bucket]++;

		let shellInStep = 0;
		for (const inv of step.invocations) {
			if (!shellNames.has(inv.name.toLowerCase())) continue;
			const command = inv.args["command"];
			if (typeof command !== "string") continue;
			const statements = shellStatements(command);
			if (statements.length === 0) continue;
			shellInStep++;
			m.shell.calls++;
			m.shell.statements += statements.length;
			m.shell.programs += statements.reduce((sum, s) => sum + pipelinePrograms(s).length, 0);
			if (statements.length > 1) m.shell.multi_statement_calls++;
			const k = statements.length;
			m.shell.statements_per_call[k === 1 ? "one" : k === 2 ? "two" : k <= 5 ? "three_to_five" : "six_or_more"]++;
		}
		if (shellInStep > 0) m.shell.steps_with_shell++;
		if (shellInStep > 1) m.shell.multi_shell_steps++;
	}
	return m;
}
