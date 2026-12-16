import type { AsyncDatabase } from "./async-db.js";

/** Run one insert statement with positional parameters. */
async function write(db: AsyncDatabase, sql: string, params: unknown[]): Promise<void> {
	await db.prepare(sql).run(...params);
}

/**
 * All SQL for the rewriting evaluation bench (`src/bench/`). Content-addressed
 * rows keyed by recipe hashes; the wire bodies live in the wire store
 * (`src/sync/wire-store.ts`) and `bench_attempt` names their record ids.
 */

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

export async function insertVariant(db: AsyncDatabase, v: VariantRow): Promise<void> {
	await write(db, "INSERT OR IGNORE INTO bench_variant (variant_id, name, source_sha256, tool_commit, axes_json, created_at) VALUES (?, ?, ?, ?, ?, ?)", [v.variant_id, v.name, v.source_sha256, v.tool_commit, v.axes_json, v.created_at]);
}

export async function insertPrompt(db: AsyncDatabase, sha256: string, role: string, text: string): Promise<void> {
	await write(db, "INSERT OR IGNORE INTO bench_prompt (sha256, role, text) VALUES (?, ?, ?)", [sha256, role, text]);
}

export async function insertModel(db: AsyncDatabase, m: { model_id: string; provider: string; model_name: string; settings_json: string; settings_hash: string }): Promise<void> {
	await write(db, "INSERT OR IGNORE INTO bench_model (model_id, provider, model_name, settings_json, settings_hash) VALUES (?, ?, ?, ?, ?)", [m.model_id, m.provider, m.model_name, m.settings_json, m.settings_hash]);
}

export async function insertPrice(db: AsyncDatabase, p: { model_id: string; effective_from: string; input: number; cachedInput: number; cacheWrite: number; output: number; source?: string | null }): Promise<void> {
	await write(db, "INSERT OR IGNORE INTO bench_price (model_id, effective_from, input_usd_per_mtok, cached_input_usd_per_mtok, cache_write_usd_per_mtok, output_usd_per_mtok, source) VALUES (?, ?, ?, ?, ?, ?, ?)", [
		p.model_id,
		p.effective_from,
		p.input,
		p.cachedInput,
		p.cacheWrite,
		p.output,
		p.source ?? null,
	]);
}

export async function insertExperimentIfAbsent(db: AsyncDatabase, e: ExperimentRow): Promise<void> {
	const cols = [e.experiment_id, e.kind, e.variant_id, e.prompt_sha256, e.model_id, e.input_text_sha256, e.input_render_sha256, e.draw, e.bench_commit, e.created_at, e.status, e.answer_sha256, e.stop_reason];
	await write(db, "INSERT OR IGNORE INTO bench_experiment (experiment_id, kind, variant_id, prompt_sha256, model_id, input_text_sha256, input_render_sha256, draw, bench_commit, created_at, status, answer_sha256, stop_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", cols);
}

export async function getExperiment(db: AsyncDatabase, id: string): Promise<ExperimentRow | undefined> {
	return (await db.prepare("SELECT * FROM bench_experiment WHERE experiment_id = ?").get(id)) as ExperimentRow | undefined;
}

/** Record the latest outcome on the experiment row. A stored success stays ok across retries. */
export async function setExperimentOutcome(db: AsyncDatabase, id: string, status: string, answerSha256: string | null, stopReason: string | null): Promise<void> {
	await db.prepare("UPDATE bench_experiment SET status = CASE WHEN status = 'ok' THEN 'ok' ELSE ? END, answer_sha256 = COALESCE(answer_sha256, ?), stop_reason = COALESCE(stop_reason, ?) WHERE experiment_id = ?").run(status, answerSha256, stopReason, id);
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

export async function insertAttempt(db: AsyncDatabase, a: AttemptRow): Promise<void> {
	const cols = [a.experiment_id, a.attempt, a.request_call_id, a.response_call_id, a.status, a.http_status, a.error_class, a.seconds, a.started_at];
	await write(db, "INSERT OR REPLACE INTO bench_attempt (experiment_id, attempt, request_call_id, response_call_id, status, http_status, error_class, seconds, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", cols);
}

export async function insertUsage(db: AsyncDatabase, u: UsageRow): Promise<void> {
	const cols = [u.experiment_id, u.attempt, u.input_tokens, u.cache_read_tokens, u.cache_write_tokens, u.output_tokens, u.reasoning_tokens, u.cost_usd_reported, u.static_prefix_bytes, u.request_bytes];
	await write(db, "INSERT OR REPLACE INTO bench_usage (experiment_id, attempt, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens, cost_usd_reported, static_prefix_bytes, request_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", cols);
}

export async function getUsage(db: AsyncDatabase, experimentId: string): Promise<UsageRow[]> {
	return (await db.prepare("SELECT * FROM bench_usage WHERE experiment_id = ? ORDER BY attempt").all(experimentId)) as UsageRow[];
}

export async function insertEvent(db: AsyncDatabase, e: { kind: string; experiment_id?: string | null; run_id?: string | null; detail_json?: string | null; at: string }): Promise<void> {
	await write(db, "INSERT INTO bench_event (kind, experiment_id, run_id, detail_json, at) VALUES (?, ?, ?, ?, ?)", [e.kind, e.experiment_id ?? null, e.run_id ?? null, e.detail_json ?? null, e.at]);
}

export async function listEvents(db: AsyncDatabase, runId?: string): Promise<EventRow[]> {
	if (runId === undefined) return (await db.prepare("SELECT * FROM bench_event ORDER BY seq").all()) as EventRow[];
	return (await db.prepare("SELECT * FROM bench_event WHERE run_id = ? ORDER BY seq").all(runId)) as EventRow[];
}

export async function insertRun(db: AsyncDatabase, r: { run_id: string; label: string; sample_id: string; created_at: string; notes?: string | null }): Promise<void> {
	await write(db, "INSERT OR IGNORE INTO bench_run (run_id, label, sample_id, created_at, notes) VALUES (?, ?, ?, ?, ?)", [r.run_id, r.label, r.sample_id, r.created_at, r.notes ?? null]);
}

export async function insertRunVariant(db: AsyncDatabase, runId: string, variantId: string): Promise<void> {
	await write(db, "INSERT OR IGNORE INTO bench_run_variant (run_id, variant_id) VALUES (?, ?)", [runId, variantId]);
}

export async function insertSample(db: AsyncDatabase, s: { sample_id: string; seed: string; rule_json: string; created_at: string }): Promise<void> {
	await write(db, "INSERT OR IGNORE INTO bench_sample (sample_id, seed, rule_json, created_at) VALUES (?, ?, ?, ?)", [s.sample_id, s.seed, s.rule_json, s.created_at]);
}

export async function insertSampleText(
	db: AsyncDatabase,
	s: { sample_id: string; text_sha256: string; order_no: number; kind: string; chars: number; format: string; half: string },
): Promise<void> {
	await write(db, "INSERT OR IGNORE INTO bench_sample_text (sample_id, text_sha256, order_no, kind, chars, format, half) VALUES (?, ?, ?, ?, ?, ?, ?)", [s.sample_id, s.text_sha256, s.order_no, s.kind, s.chars, s.format, s.half]);
}

export async function insertTextResult(db: AsyncDatabase, r: TextResultRow): Promise<void> {
	const cols = [r.run_id, r.variant_id, r.text_sha256, r.experiment_id, r.rewrite_sha256, r.words_in, r.words_out, r.vale_json, r.vale_pass, r.pref_json, r.pref_pass, r.derive_version];
	await write(db, "INSERT OR IGNORE INTO bench_text_result (run_id, variant_id, text_sha256, experiment_id, rewrite_sha256, words_in, words_out, vale_json, vale_pass, pref_json, pref_pass, derive_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", cols);
}

export async function textResultsForRun(db: AsyncDatabase, runId: string): Promise<TextResultRow[]> {
	return (await db.prepare("SELECT * FROM bench_text_result WHERE run_id = ? ORDER BY variant_id, text_sha256").all(runId)) as TextResultRow[];
}

export async function insertPair(
	db: AsyncDatabase,
	p: { pair_id: string; original_text_sha256: string; rewrite_sha256: string; judge_prompt_sha256: string; panel_version: string; writer_experiment_id: string | null },
): Promise<void> {
	await write(db, "INSERT OR IGNORE INTO bench_pair (pair_id, original_text_sha256, rewrite_sha256, judge_prompt_sha256, panel_version, writer_experiment_id) VALUES (?, ?, ?, ?, ?, ?)", [
		p.pair_id,
		p.original_text_sha256,
		p.rewrite_sha256,
		p.judge_prompt_sha256,
		p.panel_version,
		p.writer_experiment_id,
	]);
}

export async function insertVote(db: AsyncDatabase, v: VoteRow): Promise<void> {
	const cols = [v.vote_id, v.pair_id, v.judge_model_id, v.ord, v.reading, v.experiment_id, v.winner, v.reason, v.seconds, v.cost_usd];
	await write(db, "INSERT OR IGNORE INTO bench_vote (vote_id, pair_id, judge_model_id, ord, reading, experiment_id, winner, reason, seconds, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", cols);
}

/** One row per stored vote of a run with the variant and original text it compares. */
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

export async function insertEloFit(
	db: AsyncDatabase,
	f: { fit_id: string; votes_sha256: string; method_version: string; params_json: string; ratings_json: string; interval_json: string; created_at: string },
): Promise<void> {
	await write(db, "INSERT OR IGNORE INTO bench_elo_fit (fit_id, votes_sha256, method_version, params_json, ratings_json, interval_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
		f.fit_id,
		f.votes_sha256,
		f.method_version,
		f.params_json,
		f.ratings_json,
		f.interval_json,
		f.created_at,
	]);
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
				SELECT experiment_id FROM bench_text_result WHERE run_id = ?
				UNION SELECT experiment_id FROM bench_vote v JOIN bench_pair p ON p.pair_id = v.pair_id JOIN bench_text_result tr ON tr.rewrite_sha256 = p.rewrite_sha256 AND tr.run_id = ? WHERE v.experiment_id = v.experiment_id
			 )`,
		)
		.all(runId, runId)) as Array<{ kind: string; input_tokens: number; cache_read_tokens: number; cache_write_tokens: number; output_tokens: number; cost_usd_reported: number | null }>;
}

/** Sizes and counts of the wire store, for the measured compression figure. */
export async function wireCounts(db: AsyncDatabase): Promise<{ records: number; recordBytes: number; blocks: number; blockBytes: number }> {
	const r = (await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM wire_records").get()) as { n: number; b: number };
	const b = (await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM wire_blocks").get()) as { n: number; b: number };
	return { records: r.n, recordBytes: r.b, blocks: b.n, blockBytes: b.b };
}
