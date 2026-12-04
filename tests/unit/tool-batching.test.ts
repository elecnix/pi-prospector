/**
 * Unit tests for tool-call batching: the step grouping of the action stream,
 * the shell statement split, and the per-session measure. Pure functions,
 * hand-written rows, no database.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { MessageRow } from "../../src/analyze/types.js";
import { buildToolStream, toolSteps } from "../../src/analyze/tool-stream.js";
import { shellStatements, pipelinePrograms } from "../../src/analyze/shell-statements.js";
import { measureToolBatching } from "../../src/analyze/analyzers/tool-batching/detect.js";
import { DEFAULT_TOOL_BATCHING_CONFIG } from "../../src/analyze/analyzers/tool-batching/config.js";

let seq = 0;
function row(role: string, extra: Partial<MessageRow> = {}): MessageRow {
	return {
		id: `m${seq++}`,
		session_id: "s",
		parent_id: null,
		timestamp: null,
		role,
		content_text: null,
		content_thinking: null,
		tool_calls: null,
		tool_results: null,
		model: null,
		cost_usd: null,
		stop_reason: null,
		error_message: null,
		...extra,
	};
}

function calls(...list: Array<[string, Record<string, unknown>]>): string {
	return JSON.stringify(list.map(([name, args], i) => ({ id: `c${seq}-${i}`, name, arguments: args })));
}

describe("tool-batching by_hour", () => {
	it("attributes each step to the UTC hour of its call, so a session spanning midnight splits", () => {
		const rows = [
			row("user", { timestamp: "2026-12-01T23:00:00Z" }),
			row("assistant", { timestamp: "2026-12-01T23:30:00Z", tool_calls: calls(["bash", { command: "a; b" }]) }),
			row("assistant", {
				timestamp: "2026-12-02T00:10:00Z",
				tool_calls: calls(["bash", { command: "c" }], ["read", { path: "x" }]),
			}),
		];
		const m = measureToolBatching(rows, DEFAULT_TOOL_BATCHING_CONFIG);
		assert.deepEqual(Object.keys(m.by_hour).sort(), ["2026-12-01T23", "2026-12-02T00"]);
		assert.deepEqual(m.by_hour["2026-12-01T23"], { steps: 1, calls: 1, multi: 0, shell_calls: 1, statements: 2 });
		assert.deepEqual(m.by_hour["2026-12-02T00"], { steps: 1, calls: 2, multi: 1, shell_calls: 1, statements: 1 });
	});
});

describe("shellStatements", () => {
	const cases: Array<[string, number]> = [
		["npm test", 1],
		["cd /repo && npm test", 2],
		["a; b || c", 3],
		[`echo "a; b && c"`, 1],
		["cmd 2>&1 | tail -40", 1],
		["sleep 5 &\nwait", 2],
		["for f in a b; do echo $f; done", 2],
		["if test -f x; then cat x; else echo none; fi", 3],
		["# set up\nnpm ci\n\nnpm test", 2],
		["git commit -F - <<'EOF'\nline one; two\n&& three\nEOF\ngit push", 2],
		["grep -rn foo src \\\n  --include '*.ts'", 1],
		["cmd &>/dev/null; echo done", 2],
		["# set up; then && test\nnpm ci", 1],
		["npm ci # install; then && test", 1],
		["echo $# items; echo ${#arr}", 2],
		["X=$(date; hostname)", 1],
		["echo `a; b`; c", 2],
		["v=$(a $(b; c) && d) || e", 2],
		["(cd sub; make) && echo ok", 3],
		["make |& tee build.log", 1],
		["cat log |\n  grep err", 1],
		["npm ci &&\n  npm test ||\n  echo failed", 3],
		["find . -name x -exec wc -l {} \\; -print", 1],
		["echo a\\;b\\&c; d", 2],
	];
	for (const [command, n] of cases) {
		it(`counts ${n} in ${JSON.stringify(command)}`, () => {
			assert.equal(shellStatements(command).length, n);
		});
	}

	it("returns nothing for an empty command", () => {
		assert.deepEqual(shellStatements("   \n"), []);
	});
});

describe("pipelinePrograms", () => {
	it("splits a statement on its pipes", () => {
		assert.equal(pipelinePrograms("cat a | sort | uniq -c").length, 3);
	});
	it("does not split on a logical or", () => {
		assert.equal(pipelinePrograms("a || b").length, 1);
	});
});

describe("toolSteps", () => {
	it("joins the rows of one Claude Code response by their provider message id", () => {
		const rows = [
			row("user"),
			row("assistant", { provider_message_id: "msg_1", tool_calls: calls(["read", { path: "a" }]) }),
			row("assistant", { provider_message_id: "msg_1", tool_calls: calls(["read", { path: "b" }]) }),
			row("assistant", { provider_message_id: "msg_2", tool_calls: calls(["bash", { command: "ls" }]) }),
		];
		const steps = toolSteps(buildToolStream(rows).invocations);
		assert.deepEqual(
			steps.map((s) => s.invocations.length),
			[2, 1],
		);
		assert.equal(steps[0]!.stepId, "msg_1");
	});

	it("treats each row as its own step when no provider message id is recorded", () => {
		const rows = [
			row("assistant", { tool_calls: calls(["read", { path: "a" }], ["read", { path: "b" }]) }),
			row("assistant", { tool_calls: calls(["read", { path: "c" }]) }),
		];
		const steps = toolSteps(buildToolStream(rows).invocations);
		assert.deepEqual(
			steps.map((s) => s.invocations.length),
			[2, 1],
		);
		assert.equal(steps[0]!.stepId, rows[0]!.id);
	});
});

describe("measureToolBatching", () => {
	it("counts calls per step and statements per shell call", () => {
		const rows = [
			row("user", { content_text: "go" }),
			row("assistant", { tool_calls: calls(["read", { path: "a" }], ["read", { path: "b" }], ["bash", { command: "cd x && npm test | tail" }]) }),
			row("assistant", { tool_calls: calls(["bash", { command: "git status" }]) }),
			row("assistant", { tool_calls: calls(["bash", { command: "a; b" }], ["bash", { command: "c" }]) }),
			row("assistant", { content_text: "done" }),
		];
		const m = measureToolBatching(rows, DEFAULT_TOOL_BATCHING_CONFIG);
		assert.equal(m.steps_with_tools, 3);
		assert.equal(m.tool_calls, 6);
		assert.equal(m.multi_call_steps, 2);
		assert.equal(m.max_calls_per_step, 3);
		assert.deepEqual(m.calls_per_step, { one: 1, two: 1, three: 1, four: 0, five_or_more: 0 });
		assert.equal(m.shell.calls, 4);
		assert.equal(m.shell.statements, 6);
		assert.equal(m.shell.programs, 7);
		assert.equal(m.shell.multi_statement_calls, 2);
		assert.equal(m.shell.steps_with_shell, 3);
		assert.equal(m.shell.multi_shell_steps, 1);
		assert.deepEqual(m.shell.statements_per_call, { one: 2, two: 2, three_to_five: 0, six_or_more: 0 });
	});

	it("reads a shell tool name case-insensitively and skips a call without a command", () => {
		const rows = [row("assistant", { tool_calls: calls(["Bash", { command: "a && b" }], ["bash", {}]) })];
		const m = measureToolBatching(rows, DEFAULT_TOOL_BATCHING_CONFIG);
		assert.equal(m.shell.calls, 1);
		assert.equal(m.shell.statements, 2);
	});

	it("counts the steps read from the row because no provider message id was recorded", () => {
		const rows = [
			row("assistant", { provider_message_id: "msg_1", tool_calls: calls(["read", { path: "a" }]) }),
			row("assistant", { tool_calls: calls(["read", { path: "b" }]) }),
			row("assistant", { provider_message_id: null, tool_calls: calls(["read", { path: "c" }]) }),
		];
		const m = measureToolBatching(rows, DEFAULT_TOOL_BATCHING_CONFIG);
		assert.equal(m.steps_with_tools, 3);
		assert.equal(m.steps_from_row, 2);
	});

	it("measures zero for a session with no tool calls", () => {
		const m = measureToolBatching([row("user"), row("assistant", { content_text: "hi" })], DEFAULT_TOOL_BATCHING_CONFIG);
		assert.equal(m.steps_with_tools, 0);
		assert.equal(m.max_calls_per_step, 0);
		assert.equal(m.shell.calls, 0);
	});
});
