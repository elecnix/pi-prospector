import type { MetricDefinition } from "../../metrics/types.js";
import { LIMIT_HARNESS, LIMIT_VERSIONS } from "../../metrics/limits.js";

/** Limits every batching count shares. */
const SHARED = [
	"A step is one provider response. Claude Code writes one response as several rows that share a provider message id, and those rows count as one step. The id started a capture era on 2026-08-15. A Claude Code row synced before then counts as a step of its own, and `steps_from_row` counts those steps, so a Claude Code session where it is above zero has unknown batch sizes until it is synced again. pi and Codex keep one response on one row, so a step read from the row is exact there.",
	"A batch the model asked for is not proof the host ran the calls at once. Some hosts run a step's calls one after another.",
	"`by_hour` splits the same counts by the UTC hour each step's calls were made in, so a reader places every call on its own day rather than on the day the session started. Hours convert exactly to a local day at a whole-hour offset, and an offset with a half hour can place a call near midnight on the neighbouring day.",
	LIMIT_HARNESS,
	LIMIT_VERSIONS,
];

/** Limits every shell statement count shares. */
const SHELL = [
	"Statements are split on `&&`, `||`, `;`, a background `&` and newlines, after heredoc bodies and quoted strings are removed. A command substitution, `$(...)` or backticks, belongs to the statement that holds it, and a script the call starts counts as one statement. A subshell, a brace group or a function body counts each command inside it.",
	"A loop or a conditional counts its header and each body command once, however many times the body ran.",
	"Comments and blank lines are not statements, and a separator inside a comment splits nothing.",
];

export const metrics: MetricDefinition[] = [
	{
		id: "tool-batching.calls-per-step",
		name: "Tool calls per step",
		definition: "Tool calls a step issued, over the steps that issued at least one. The node also buckets steps by size (1, 2, 3, 4, 5 or more) and records the largest.",
		measurement: "counted",
		unit: "tool calls per step",
		denominator: "steps that issued at least one tool call",
		limitations: [...SHARED],
	},
	{
		id: "tool-batching.multi-call-steps",
		name: "Steps with more than one tool call",
		definition: "Steps that issued two or more tool calls, as a share of the steps that issued at least one. The node records the count, and the share divides it by `steps_with_tools`.",
		measurement: "counted",
		unit: "share of steps",
		denominator: "steps that issued at least one tool call",
		limitations: [...SHARED],
	},
	{
		id: "tool-batching.statements-per-shell-call",
		name: "Statements per shell call",
		definition: "Statements a shell call ran, over the shell calls that carried a command. The node also counts the pipeline programs, the calls with more than one statement, and buckets calls by statement count (1, 2, 3 to 5, 6 or more).",
		measurement: "rule-based",
		unit: "statements per shell call",
		denominator: "shell calls that carried a command",
		limitations: [...SHELL, ...SHARED],
	},
	{
		id: "tool-batching.multi-shell-steps",
		name: "Steps with more than one shell call",
		definition: "Steps that issued two or more shell calls, as a share of the steps that issued at least one. The node records the count, and the share divides it by `shell.steps_with_shell`.",
		measurement: "counted",
		unit: "share of steps",
		denominator: "steps that issued at least one shell call",
		limitations: [...SHARED],
	},
];
