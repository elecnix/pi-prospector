import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tempDb, insertSession } from "./helpers.js";
import { localDayOf } from "../../src/analyze/analyzers/token-units/leaves.js";
import { leavesOutput, reportOutput } from "../../src/analyze/analyzers/token-units/report.js";
import type { AnalysisNodeRow, AnalyzerOutputContext } from "../../src/analyze/types.js";

/**
 * The JSON output exists so another page can draw the same numbers the HTML
 * report draws. Two renders of one graph must therefore be *one* payload, not
 * two implementations that agree today: a reader comparing the friction
 * report's treemap with `token-report.html` must never find two totals.
 */

function totals(unit: number) {
	return { input: unit, output: 0, cache_read: 0, cache_write: 0, equivalents: unit, mite: unit / 1_000_000, calls: 1 };
}

/** A node's totals are the sum of its segments, as the analyzer writes them. */
function sumTotals(list: Array<ReturnType<typeof totals>>) {
	return list.reduce(
		(acc, t) => ({
			input: acc.input + t.input,
			output: acc.output + t.output,
			cache_read: acc.cache_read + t.cache_read,
			cache_write: acc.cache_write + t.cache_write,
			equivalents: acc.equivalents + t.equivalents,
			mite: acc.mite + t.mite,
			calls: acc.calls + t.calls,
		}),
		{ input: 0, output: 0, cache_read: 0, cache_write: 0, equivalents: 0, mite: 0, calls: 0 },
	);
}

function tokenNode(sessionId: string, segmentDays: string[]): AnalysisNodeRow {
	// The segments sit at midday UTC; the assertions below never spell out a
	// local day, they derive it through the same `localDayOf` the analyzer uses,
	// so the suite passes from UTC-11 to UTC+14.
	const segments = segmentDays.map((day, i) => ({
		ordinal: i,
		user_message_id: `u${i + 1}`,
		started_at: `${day}T12:00:00Z`,
		ended_at: `${day}T12:05:00Z`,
		totals: totals((i + 1) * 1_000_000),
		models: ["frontier"],
	}));
	const nodeTotals = sumTotals(segments.map((s) => s.totals));
	return {
		id: `node-${sessionId}`,
		session_id: sessionId,
		analyzer_id: "token-units",
		analyzer_version_id: "v",
		config_id: "cfg",
		run_id: "run",
		node_kind: "metric",
		content_json: JSON.stringify({
			session_id: sessionId,
			unit: "MITE",
			equivalents_per_mite: 1_000_000,
			weights: { input: 1, output: 15, cache_read: 0.1, cache_write: 1.25 },
			totals: nodeTotals,
			by_model: { frontier: nodeTotals },
			segments,
			coverage: { assistant_rows: segments.length, calls_without_usage: 0, rows_without_key: 0, billed_calls: segments.length },
		}),
		source_set_hash: "sset",
		input_key: `ik-${sessionId}`,
		output_key: `ok-${sessionId}`,
		config_fingerprint: "cfg",
		model_used: null,
		cost_usd: null,
		tokens_used: null,
		duration_ms: null,
		created_at: "2026-08-16T12:00:00Z",
	};
}

function classNode(sessionId: string): AnalysisNodeRow {
	return {
		id: `cls-${sessionId}`,
		session_id: sessionId,
		analyzer_id: "request-classes",
		analyzer_version_id: "v",
		config_id: "cfg",
		run_id: "run",
		node_kind: "classification",
		content_json: JSON.stringify({
			session_id: sessionId,
			classes: [{ name: "CI triage", requests: [1, 2] }],
			request_message_ids: ["u1", "u2"],
			truncated: 0,
		}),
		source_set_hash: "sset",
		input_key: `ik-${sessionId}`,
		output_key: `okcls-${sessionId}`,
		config_fingerprint: "cfg",
		model_used: null,
		cost_usd: null,
		tokens_used: null,
		duration_ms: null,
		created_at: "2026-08-16T12:00:00Z",
	};
}

async function context(options: Record<string, string>): Promise<{ ctx: AnalyzerOutputContext; close: () => Promise<void> }> {
	const { db, close } = await tempDb();
	await insertSession(db, "s-1", "/Users/x/Source/alpha/main/a.jsonl", "", "pi");
	const nodes = [tokenNode("s-1", ["2026-08-14", "2026-08-15"])];
	return {
		ctx: {
			db,
			ownNodes: Promise.resolve(nodes),
			getNodes: async (analyzerId: string) => (analyzerId === "request-classes" ? [classNode("s-1")] : []),
			config: {},
			options,
		},
		close,
	};
}

function pagePayload(html: string): unknown {
	const match = html.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/);
	assert.ok(match, "the page must embed its payload");
	return JSON.parse(match![1]!);
}

describe("token-units leaves output", () => {
	it("emits the same payload the HTML report embeds", async () => {
		const { ctx, close } = await context({ day: "all" });
		try {
			const page = await reportOutput.render(ctx);
			const json = await leavesOutput.render(ctx);

			assert.equal(json.length, 1);
			assert.equal(json[0]!.mediaType, "application/json");
			assert.equal(json[0]!.filename, "token-leaves-all.json");

			// Exact equality, no carve-outs: the page adds its own render stamp on
			// top of this payload, and nothing else may differ.
			const fromPage = pagePayload(page[0]!.content) as Record<string, unknown>;
			const fromJson = JSON.parse(json[0]!.content) as Record<string, unknown>;
			assert.ok(typeof fromPage["generatedAt"] === "string", "the page carries its render stamp");
			assert.equal(fromJson["generatedAt"], undefined, "the shared payload carries none");
			delete fromPage["generatedAt"];
			assert.deepEqual(fromJson, fromPage);
		} finally {
			await close();
		}
	});

	it("selects a window with since and until, and still reports every day's total", async () => {
		const { ctx, close } = await context({ since: "2026-08-15T00:00:00Z", until: "2026-08-16T00:00:00Z", previews: "false" });
		const json = await leavesOutput.render(ctx).finally(close);
		const payload = JSON.parse(json[0]!.content) as {
			leaves: unknown[][];
			daily: Array<{ day: string; mite: number }>;
			window: { since: string; until: string } | null;
		};

		// One request fell on 08-14; only 08-15's request is in the window.
		assert.equal(payload.leaves.length, 1);
		assert.equal(payload.window?.since, "2026-08-15T00:00:00Z");
		assert.equal(payload.window?.until, "2026-08-16T00:00:00Z");
		// Daily totals are the history a median is taken over, so both days appear.
		assert.deepEqual(payload.daily.map((d) => d.day), [localDayOf("2026-08-14T12:00:00Z"), localDayOf("2026-08-15T12:00:00Z")]);
		assert.equal(payload.daily[0]!.mite, 1);
		assert.equal(payload.daily[1]!.mite, 2);
	});

	it("keeps days to the days the leaves cover, while daily keeps the corpus history", async () => {
		const { ctx, close } = await context({ since: "2026-08-15T00:00:00Z", until: "2026-08-16T00:00:00Z", previews: "false" });
		try {
			const json = await leavesOutput.render(ctx);
			const payload = JSON.parse(json[0]!.content) as { days: string[]; daily: Array<{ day: string }> };
			assert.deepEqual(payload.days, [localDayOf("2026-08-15T12:00:00Z")], "days names the range the leaves cover");
			assert.deepEqual(payload.daily.map((d) => d.day), [localDayOf("2026-08-14T12:00:00Z"), localDayOf("2026-08-15T12:00:00Z")], "daily keeps every day");
		} finally {
			await close();
		}
	});

	it("refuses a request that mixes a day with a since/until window", async () => {
		const { ctx, close } = await context({ day: "2026-08-14", since: "2026-08-14T00:00:00Z" });
		try {
			await assert.rejects(leavesOutput.render(ctx), /day/);
		} finally {
			await close();
		}
	});
});
