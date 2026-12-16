import type { AsyncDatabase } from "./async-db.js";

/**
 * All SQL for the rewriting evaluation bench (`src/bench/`). Content-addressed
 * rows keyed by recipe hashes; the wire bodies live in the wire store
 * (`src/sync/wire-store.ts`) and `bench_attempt` names their record ids.
 */

/** The tables this module writes, each with its insert verb and column list. */
export const INSERT_SPECS = {
	bench_variant: { verb: "OR IGNORE", columns: ["variant_id", "name", "source_sha256", "tool_commit", "axes_json", "created_at"] },
	bench_prompt: { verb: "OR IGNORE", columns: ["sha256", "role", "text"] },
	bench_model: { verb: "OR IGNORE", columns: ["model_id", "provider", "model_name", "settings_json", "settings_hash"] },
	bench_price: { verb: "OR IGNORE", columns: ["model_id", "effective_from", "input_usd_per_mtok", "cached_input_usd_per_mtok", "cache_write_usd_per_mtok", "output_usd_per_mtok", "source"] },
	bench_experiment: {
		verb: "OR IGNORE",
		columns: ["experiment_id", "kind", "variant_id", "prompt_sha256", "model_id", "input_text_sha256", "input_render_sha256", "draw", "bench_commit", "created_at", "status", "answer_sha256", "stop_reason"],
	},
	bench_attempt: { verb: "OR REPLACE", columns: ["experiment_id", "attempt", "request_call_id", "response_call_id", "status", "http_status", "error_class", "seconds", "started_at", "run_id"] },
	bench_usage: { verb: "OR REPLACE", columns: ["experiment_id", "attempt", "input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens", "cost_usd_reported", "static_prefix_bytes", "request_bytes"] },
	bench_event: { verb: "", columns: ["kind", "experiment_id", "run_id", "detail_json", "at"] },
	bench_run: { verb: "OR IGNORE", columns: ["run_id", "label", "sample_id", "created_at", "notes", "status"] },
	bench_run_variant: { verb: "OR IGNORE", columns: ["run_id", "variant_id"] },
	bench_sample: { verb: "OR IGNORE", columns: ["sample_id", "seed", "rule_json", "created_at"] },
	bench_sample_text: { verb: "OR IGNORE", columns: ["sample_id", "text_sha256", "order_no", "kind", "chars", "format", "half"] },
	bench_text_result: {
		verb: "OR IGNORE",
		columns: ["run_id", "variant_id", "text_sha256", "experiment_id", "pref_experiment_id", "rewrite_sha256", "words_in", "words_out", "vale_json", "vale_pass", "pref_json", "pref_pass", "derive_version"],
	},
	bench_pair: { verb: "OR IGNORE", columns: ["pair_id", "original_text_sha256", "rewrite_sha256", "judge_prompt_sha256", "panel_version", "writer_experiment_id"] },
	bench_vote: { verb: "OR IGNORE", columns: ["vote_id", "pair_id", "judge_model_id", "ord", "reading", "experiment_id", "winner", "reason", "seconds", "cost_usd"] },
	bench_elo_fit: { verb: "OR IGNORE", columns: ["fit_id", "votes_sha256", "method_version", "params_json", "ratings_json", "interval_json", "created_at"] },
} as const;
export type BenchTable = keyof typeof INSERT_SPECS;

/** Insert one row into one bench table from a record keyed by column name. */
export async function insertBenchRow(db: AsyncDatabase, table: BenchTable, row: Record<string, unknown>): Promise<void> {
	const spec = INSERT_SPECS[table];
	const verb = spec.verb === "" ? "" : `${spec.verb} `;
	const sql = `INSERT ${verb}INTO ${table} (${spec.columns.join(", ")}) VALUES (${spec.columns.map(() => "?").join(", ")})`;
	await db.prepare(sql).run(...spec.columns.map((c) => row[c] ?? null));
}

export interface VariantRow {
	variant_id: string;
	name: string;
	source_sha256: string;
	tool_commit: string | null;
	axes_json: string;
	created_at: string;
}

export interface ExperimentRow {
	experiment_id: string;
	kind: string;
	variant_id: string;
	prompt_sha256: string;
	model_id: string;
	input_text_sha256: string;
	input_render_sha256: string;
	draw: number;
	bench_commit: string;
	created_at: string;
	status: string;
	answer_sha256: string | null;
	stop_reason: string | null;
}

export interface AttemptRow {
	experiment_id: string;
	attempt: number;
	request_call_id: string | null;
	response_call_id: string | null;
	status: string;
	http_status: number | null;
	error_class: string | null;
	seconds: number;
	started_at: string;
	run_id: string | null;
}

export interface UsageRow {
	experiment_id: string;
	attempt: number;
	input_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	output_tokens: number;
	reasoning_tokens: number;
	cost_usd_reported: number | null;
	static_prefix_bytes: number | null;
	request_bytes: number | null;
}

export interface TextResultRow {
	run_id: string;
	variant_id: string;
	text_sha256: string;
	experiment_id: string;
	pref_experiment_id: string | null;
	rewrite_sha256: string;
	words_in: number;
	words_out: number;
	vale_json: string;
	vale_pass: number;
	pref_json: string;
	pref_pass: number;
	derive_version: string;
}

export interface VoteRow {
	vote_id: string;
	pair_id: string;
	judge_model_id: string;
	ord: number;
	reading: number;
	experiment_id: string;
	winner: string | null;
	reason: string | null;
	seconds: number;
	cost_usd: number | null;
}

export interface EventRow {
	seq: number;
	kind: string;
	experiment_id: string | null;
	run_id: string | null;
	detail_json: string | null;
	at: string;
}

export async function getExperiment(db: AsyncDatabase, id: string): Promise<ExperimentRow | undefined> {
	return (await db.prepare("SELECT * FROM bench_experiment WHERE experiment_id = ?").get(id)) as ExperimentRow | undefined;
}

/** Record the latest outcome on the experiment row: a stored success stays ok, and the answer hash and stop reason take the latest attempt's values. */
export async function setExperimentOutcome(db: AsyncDatabase, id: string, status: string, answerSha256: string | null, stopReason: string | null): Promise<void> {
	await db.prepare("UPDATE bench_experiment SET status = CASE WHEN status = 'ok' THEN 'ok' ELSE ? END, answer_sha256 = COALESCE(?, answer_sha256), stop_reason = ? WHERE experiment_id = ?").run(status, answerSha256, stopReason, id);
}

export async function nextAttemptNo(db: AsyncDatabase, experimentId: string): Promise<number> {
	const row = (await db.prepare("SELECT COALESCE(MAX(attempt), 0) AS n FROM bench_attempt WHERE experiment_id = ?").get(experimentId)) as { n: number };
	return row.n + 1;
}

export async function getAttempts(db: AsyncDatabase, experimentId: string): Promise<AttemptRow[]> {
	return (await db.prepare("SELECT * FROM bench_attempt WHERE experiment_id = ? ORDER BY attempt").all(experimentId)) as AttemptRow[];
}

export async function getOkAttempt(db: AsyncDatabase, experimentId: string): Promise<AttemptRow | undefined> {
	return (await db.prepare("SELECT * FROM bench_attempt WHERE experiment_id = ? AND status = 'ok' AND response_call_id IS NOT NULL ORDER BY attempt LIMIT 1").get(experimentId)) as AttemptRow | undefined;
}

export interface PriceRow {
	model_id: string;
	effective_from: string;
	input_usd_per_mtok: number;
	cached_input_usd_per_mtok: number;
	cache_write_usd_per_mtok: number;
	output_usd_per_mtok: number;
}

/** The price row in force for a model: its newest effective_from. */
export async function latestPrice(db: AsyncDatabase, modelId: string): Promise<PriceRow | undefined> {
	return (await db.prepare("SELECT * FROM bench_price WHERE model_id = ? ORDER BY effective_from DESC LIMIT 1").get(modelId)) as PriceRow | undefined;
}

/**
 * What one run has spent so far: every stored usage row of the run's attempts,
 * priced at its model's current price. `unpriced` counts usage rows whose model
 * has no price row, which the budget treats as unknown rather than zero.
 */
export async function runCost(db: AsyncDatabase, runId: string): Promise<{ usd: number; unpriced: number }> {
	const row = (await db
		.prepare(
			`SELECT
				COALESCE(SUM(
					((u.input_tokens - u.cache_read_tokens - u.cache_write_tokens) * p.input_usd_per_mtok
					 + u.cache_read_tokens * p.cached_input_usd_per_mtok
					 + u.cache_write_tokens * p.cache_write_usd_per_mtok
					 + u.output_tokens * p.output_usd_per_mtok) / 1000000.0), 0) AS usd,
				COALESCE(SUM(CASE WHEN p.model_id IS NULL THEN 1 ELSE 0 END), 0) AS unpriced
			 FROM bench_attempt a
			 JOIN bench_usage u ON u.experiment_id = a.experiment_id AND u.attempt = a.attempt
			 JOIN bench_experiment e ON e.experiment_id = a.experiment_id
			 LEFT JOIN bench_price p ON p.model_id = e.model_id
				AND p.effective_from = (SELECT MAX(p2.effective_from) FROM bench_price p2 WHERE p2.model_id = e.model_id)
			 WHERE a.run_id = ?`,
		)
		.get(runId)) as { usd: number; unpriced: number };
	return { usd: row.usd, unpriced: row.unpriced };
}

export async function setRunStatus(db: AsyncDatabase, runId: string, status: string): Promise<void> {
	await db.prepare("UPDATE bench_run SET status = ? WHERE run_id = ?").run(status, runId);
}

export async function getUsage(db: AsyncDatabase, experimentId: string): Promise<UsageRow[]> {
	return (await db.prepare("SELECT * FROM bench_usage WHERE experiment_id = ? ORDER BY attempt").all(experimentId)) as UsageRow[];
}

export async function listEvents(db: AsyncDatabase, runId?: string): Promise<EventRow[]> {
	if (runId === undefined) return (await db.prepare("SELECT * FROM bench_event ORDER BY seq").all()) as EventRow[];
	return (await db.prepare("SELECT * FROM bench_event WHERE run_id = ? ORDER BY seq").all(runId)) as EventRow[];
}

export async function textResultsForRun(db: AsyncDatabase, runId: string): Promise<TextResultRow[]> {
	return (await db.prepare("SELECT * FROM bench_text_result WHERE run_id = ? ORDER BY variant_id, text_sha256").all(runId)) as TextResultRow[];
}

/**
 * One row per stored vote of a run with the variant and original text it
 * compares. When two variants produce the same rewrite they share one pair and
 * the join yields that pair's votes once per producing variant. The Elo fit
 * dedupes on (variant, text, vote_id).
 */
export async function votesWithVariants(
	db: AsyncDatabase,
	runId: string,
): Promise<Array<{ variant_id: string; text_sha256: string; judge_model_id: string; ord: number; reading: number; winner: string | null; vote_id: string }>> {
	return (await db
		.prepare(
			`SELECT tr.variant_id AS variant_id, p.original_text_sha256 AS text_sha256, v.judge_model_id AS judge_model_id, v.ord AS ord, v.reading AS reading, v.winner AS winner, v.vote_id AS vote_id
			 FROM bench_vote v
			 JOIN bench_pair p ON p.pair_id = v.pair_id
			 JOIN bench_text_result tr ON tr.rewrite_sha256 = p.rewrite_sha256 AND tr.run_id = ?
			 ORDER BY tr.variant_id, p.original_text_sha256, v.judge_model_id, v.ord, v.reading`,
		)
		.all(runId)) as Array<{ variant_id: string; text_sha256: string; judge_model_id: string; ord: number; reading: number; winner: string | null; vote_id: string }>;
}

/** Usage rows of the successful call behind each text result of a run. */
export async function usageForRun(
	db: AsyncDatabase,
	runId: string,
): Promise<Array<{ variant_id: string; input_tokens: number; cache_read_tokens: number; cache_write_tokens: number; output_tokens: number; reasoning_tokens: number; cost_usd_reported: number | null; kind: string }>> {
	return (await db
		.prepare(
			`SELECT tr.variant_id AS variant_id, u.input_tokens AS input_tokens, u.cache_read_tokens AS cache_read_tokens, u.cache_write_tokens AS cache_write_tokens,
			        u.output_tokens AS output_tokens, u.reasoning_tokens AS reasoning_tokens, u.cost_usd_reported AS cost_usd_reported, e.kind AS kind
			 FROM bench_text_result tr
			 JOIN bench_experiment e ON e.experiment_id = tr.experiment_id
			 JOIN bench_usage u ON u.experiment_id = tr.experiment_id
			  AND u.attempt = (SELECT MIN(a.attempt) FROM bench_attempt a WHERE a.experiment_id = tr.experiment_id AND a.status = 'ok')
			 WHERE tr.run_id = ?`,
		)
		.all(runId)) as Array<{ variant_id: string; input_tokens: number; cache_read_tokens: number; cache_write_tokens: number; output_tokens: number; reasoning_tokens: number; cost_usd_reported: number | null; kind: string }>;
}

/** Cost and token figures of a run over every experiment in it, including judge and preference calls. */
export async function usageForExperimentsOfRun(
	db: AsyncDatabase,
	runId: string,
): Promise<Array<{ kind: string; input_tokens: number; cache_read_tokens: number; cache_write_tokens: number; output_tokens: number; cost_usd_reported: number | null }>> {
	return (await db
		.prepare(
			`SELECT e.kind AS kind, u.input_tokens AS input_tokens, u.cache_read_tokens AS cache_read_tokens, u.cache_write_tokens AS cache_write_tokens,
			        u.output_tokens AS output_tokens, u.cost_usd_reported AS cost_usd_reported
			 FROM bench_usage u JOIN bench_experiment e ON e.experiment_id = u.experiment_id
			 WHERE u.experiment_id IN (
				SELECT tr.experiment_id FROM bench_text_result tr WHERE tr.run_id = ?
				UNION SELECT tr.pref_experiment_id FROM bench_text_result tr WHERE tr.run_id = ? AND tr.pref_experiment_id IS NOT NULL
				UNION SELECT v.experiment_id FROM bench_vote v JOIN bench_pair p ON p.pair_id = v.pair_id JOIN bench_text_result tr ON tr.rewrite_sha256 = p.rewrite_sha256 AND tr.run_id = ?
			 )`,
		)
		.all(runId, runId, runId)) as Array<{ kind: string; input_tokens: number; cache_read_tokens: number; cache_write_tokens: number; output_tokens: number; cost_usd_reported: number | null }>;
}

/** Sizes and counts of the wire store, for the measured compression figure. */
export async function wireCounts(db: AsyncDatabase): Promise<{ records: number; recordBytes: number; blocks: number; blockBytes: number }> {
	const r = (await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM wire_records").get()) as { n: number; b: number };
	const b = (await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM wire_blocks").get()) as { n: number; b: number };
	return { records: r.n, recordBytes: r.b, blocks: b.n, blockBytes: b.b };
}
