/**
 * The session's action stream, reconstructed once for every analyzer that needs it.
 *
 * Two kinds of thing go wrong in a session, and they are not the same kind of
 * thing:
 *
 *   - a **tool failure** — the model asked for a well-formed action and the tool
 *     itself refused or errored;
 *   - a **turn failure** — the model's own generation never produced a usable
 *     result at all, so no tool was ever reached.
 *
 * Both are read from the same message stream, so both live here. Keeping the
 * reconstruction in one module is what lets the trajectory analyzer and the
 * failure analyzer agree on what "the third call" and "that call failed" mean;
 * two private walkers over the same rows would drift the moment either was fixed.
 *
 * Pairing is by the provider's tool-call id. An earlier positional walk paired
 * the Nth call with the Nth result gathered from a map, which mis-attributed
 * every error in any session where a step issued several calls or a result never
 * arrived — the errors landed on the wrong calls, silently.
 */

import type { MessageRow } from "./types.js";
import type { SubagentOutcome } from "../sync/parser.js";

/** A tool result, as recorded on the message that carried it. */
export interface ToolOutcome {
	/** The message row that carried the result. */
	messageId: string;
	isError: boolean;
	/** Length of the result text, as recorded at ingest. */
	textLength: number;
	/**
	 * The ingest-time classification of an orchestration tool's result (see
	 * `classifySubagentResult`), or null for every other result. The revive
	 * marker's run id lives here — it is what ties a revived call back to the
	 * child run it resumed, and with it to that run's artifact metadata.
	 */
	subagent: SubagentOutcome | null;
	/**
	 * The failed result's text, or null.
	 *
	 * Only populated when the carrying row held exactly one result, because the
	 * transcript joins several results' texts into a single field and there is no
	 * honest way to split them back apart. A guess here would attribute one
	 * tool's error message to another tool.
	 */
	errorText: string | null;
}

/** One tool call in the session's ordered action stream, with its outcome. */
export interface ToolInvocation {
	/** The provider's tool-call id, or "" when the transcript recorded none. */
	callId: string;
	name: string;
	args: Record<string, unknown>;
	/** The assistant message that issued the call. */
	messageId: string;
	/**
	 * The step that issued the call: the provider's response id when the host
	 * recorded one, otherwise the issuing message's id. Claude Code splits one
	 * response over several rows, so calls the model made together can sit on
	 * different messages and still share a step.
	 */
	stepId: string;
	/** Position in the session's tool-call stream, from 0. */
	ordinal: number;
	/** The paired result, or null when none was ever recorded (an abandoned call). */
	outcome: ToolOutcome | null;
	/** Billed cost of the assistant turn that issued the call, or null when unrecorded. */
	costUsd: number | null;
}

/**
 * An assistant generation that ended in a recorded failure.
 *
 * The tokens were billed and nothing usable came back, so a turn failure is
 * simultaneously the most expensive kind of friction and the one no analyzer
 * could see before sync captured `stop_reason`/`error_message`.
 */
export interface TurnFailure {
	messageId: string;
	/** The host's stop reason, verbatim. */
	stopReason: string | null;
	/** The host's error text, verbatim. Empty when the host recorded a failure with no text. */
	errorText: string;
	/** Billed cost of the failed generation, or null when unrecorded. */
	costUsd: number | null;
}

/** What the stream could and could not be read from — coverage, never assumed. */
export interface StreamCoverage {
	/** Assistant messages in the session. */
	assistantTurnCount: number;
	/** Tool calls issued. */
	toolCallCount: number;
	/**
	 * Whether the session carries any `stop_reason` at all. False means the rows
	 * were indexed before sync captured it, so "no turn failures" means "not
	 * known", not "none happened". A full re-sync backfills it.
	 */
	stopReasonRecorded: boolean;
}

export interface ToolStream {
	invocations: ToolInvocation[];
	turnFailures: TurnFailure[];
	coverage: StreamCoverage;
}

interface RawResult {
	toolCallId: string;
	toolName: string;
	isError: boolean;
	textLength: number;
	subagent: SubagentOutcome | null;
}

/**
 * Reconstruct a session's action stream from its messages, in order.
 *
 * Calls are matched to results by tool-call id. Calls or results that carry no
 * id — older transcripts — fall back to first-in-first-out matching *among the
 * id-less ones only*, so the presence of one legacy row cannot dislodge the
 * exact pairings around it. A result whose id matches no call pairs with the
 * earliest waiting id-less call of the same tool: sessions indexed before sync
 * stored the call id hold exactly that shape.
 */
export function buildToolStream(messages: MessageRow[]): ToolStream {
	const invocations: ToolInvocation[] = [];
	const turnFailures: TurnFailure[] = [];
	let assistantTurnCount = 0;
	let stopReasonRecorded = false;

	// Pass 1: the calls, in stream order.
	for (const m of messages) {
		if (m.role === "assistant") {
			assistantTurnCount++;
			if (m.stop_reason !== null && m.stop_reason !== undefined) stopReasonRecorded = true;
			if (isTurnFailure(m)) {
				turnFailures.push({
					messageId: m.id,
					stopReason: m.stop_reason ?? null,
					errorText: m.error_message ?? "",
					costUsd: typeof m.cost_usd === "number" && m.cost_usd > 0 ? m.cost_usd : null,
				});
			}
		}
		if (m.role !== "assistant" || !m.tool_calls) continue;
		for (const tc of parseToolCalls(m.tool_calls)) {
			invocations.push({
				callId: tc.id,
				name: tc.name,
				args: tc.arguments,
				messageId: m.id,
				stepId: m.provider_message_id ?? m.id,
				ordinal: invocations.length,
				outcome: null,
				costUsd: typeof m.cost_usd === "number" && m.cost_usd > 0 ? m.cost_usd : null,
			});
		}
	}

	// Pass 2: the results, matched back to the calls that asked for them.
	const byCallId = new Map<string, ToolInvocation>();
	for (const inv of invocations) {
		if (inv.callId && !byCallId.has(inv.callId)) byCallId.set(inv.callId, inv);
	}
	const idless = invocations.filter((inv) => !inv.callId);

	for (const m of messages) {
		if (m.role !== "toolResult" || !m.tool_results) continue;
		const results = parseToolResults(m.tool_results);
		for (const r of results) {
			const target = r.toolCallId
				? (byCallId.get(r.toolCallId) ?? firstUnpairedIdless(idless, r.toolName))
				: firstUnpairedIdless(idless, r.toolName);
			if (!target || target.outcome) continue;
			target.outcome = {
				messageId: m.id,
				isError: r.isError,
				textLength: r.textLength,
				// One result on the row → its text is unambiguously this result's.
				errorText: r.isError && results.length === 1 ? (m.content_text ?? null) : null,
				subagent: r.subagent,
			};
		}
	}

	return {
		invocations,
		turnFailures,
		coverage: { assistantTurnCount, toolCallCount: invocations.length, stopReasonRecorded },
	};
}

/** The tool calls one step issued, in stream order. */
export interface ToolStep {
	stepId: string;
	invocations: ToolInvocation[];
}

/**
 * The action stream grouped by the step that issued each call, in the order
 * each step first appears.
 *
 * The calls of one step are the calls the model asked for in one response, so
 * the size of a step is how many tool calls the model batched together. A
 * step that issued no call does not appear.
 */
export function toolSteps(invocations: readonly ToolInvocation[]): ToolStep[] {
	const byId = new Map<string, ToolStep>();
	for (const inv of invocations) {
		let step = byId.get(inv.stepId);
		if (!step) {
			step = { stepId: inv.stepId, invocations: [] };
			byId.set(inv.stepId, step);
		}
		step.invocations.push(inv);
	}
	return [...byId.values()];
}

/**
 * The earliest id-less call still waiting for a result, among those that asked
 * for the named tool.
 *
 * Rows indexed before sync kept the provider's call id hold calls with no id
 * beside results that carry one, so the id on the result matches nothing. The
 * tool name is the only thing the two sides still share. A result that names no
 * tool matches the earliest waiting call of any name.
 */
function firstUnpairedIdless(idless: ToolInvocation[], toolName: string): ToolInvocation | undefined {
	return idless.find((inv) => !inv.outcome && (toolName === "" || inv.name === toolName));
}

/**
 * Whether an assistant row records a failed generation.
 *
 * `aborted` is deliberately included: the host recorded it as a non-completion
 * and the classifier — not this function — is what decides an abort is the
 * operator's doing rather than a defect.
 */
function isTurnFailure(m: MessageRow): boolean {
	if (m.error_message) return true;
	const sr = m.stop_reason;
	return sr === "error" || sr === "aborted";
}

/** Parse the stored `tool_calls` JSON, tolerating older shapes and malformed rows. */
export function parseToolCalls(json: string): Array<{ id: string; name: string; arguments: Record<string, unknown> }> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const out: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
	for (const raw of parsed) {
		if (!raw || typeof raw !== "object") continue;
		const tc = raw as Record<string, unknown>;
		// Stored calls carry their arguments under `arguments`; rows written by an
		// older parser, and Claude's own shape, use `input`.
		const args = tc["arguments"] ?? tc["input"];
		out.push({
			id: typeof tc["id"] === "string" ? tc["id"] : "",
			name: typeof tc["name"] === "string" ? tc["name"] : "",
			arguments: args && typeof args === "object" ? (args as Record<string, unknown>) : {},
		});
	}
	return out;
}

/**
 * Whether a result row carries exactly one result.
 *
 * A row's text belongs to its one result only when the row holds one result.
 * The transcript joins several results' texts into a single field, and there
 * is no honest way to split them back apart, so a row with several results
 * carries no text an analyzer can attribute to any of them.
 */
export function singleResult(json: string | null): boolean {
	if (!json) return false;
	try {
		const parsed: unknown = JSON.parse(json);
		return Array.isArray(parsed) && parsed.length === 1;
	} catch {
		return false;
	}
}

/** Parse the stored `tool_results` JSON, tolerating malformed rows. */
function parseToolResults(json: string): RawResult[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const out: RawResult[] = [];
	for (const raw of parsed) {
		if (!raw || typeof raw !== "object") continue;
		const tr = raw as Record<string, unknown>;
		out.push({
			toolCallId: typeof tr["toolCallId"] === "string" ? tr["toolCallId"] : "",
			toolName: typeof tr["toolName"] === "string" ? tr["toolName"] : "",
			isError: Boolean(tr["isError"]),
			textLength: typeof tr["textLength"] === "number" ? tr["textLength"] : 0,
			subagent:
				tr["subagent"] && typeof tr["subagent"] === "object"
					? (tr["subagent"] as SubagentOutcome)
					: null,
		});
	}
	return out;
}
