import { randomUUID } from "node:crypto";
import type { AsyncDatabase } from "../db/async-db.js";
import * as q from "../db/bench-queries.js";
import { canonicalJson, recipeId, sha256Hex } from "./hash.js";
import { BudgetStoppedError, estimateCostUsd } from "./budget.js";
import type { ModelProvider } from "./provider.js";
import { normalizeUsage } from "./usage.js";
import type { ModelSettings } from "./types.js";
import { readStoredBody, recordExchange, wireIds } from "./wire.js";

export interface ModelRef {
	id: string;
	settings: ModelSettings;
}

export interface ModelCallRequest {
	kind: "write" | "judge" | "prefer";
	variantId: string;
	promptSha256: string;
	model: ModelRef;
	inputTextSha256: string;
	system: string;
	user: string;
	renderSha256: string;
	staticPrefixBytes: number;
	draw: number;
	chainKey: string;
	runId?: string | null;
	benchCommit: string;
	/** Bytes at the start of `user` that stay the same across texts, where a live route may put a cache breakpoint. */
	userPrefixBytes?: number;
}

export interface ModelCallResult {
	experimentId: string;
	status: "ok" | "empty" | "error";
	answer: string;
	cached: boolean;
	attempt: number;
	callId: string | null;
	seconds: number;
}

export interface ModelRow {
	model_id: string;
	provider: string;
	model_name: string;
	settings_json: string;
	settings_hash: string;
}

/**
 * The experiment store over an open pi-prospector database. Each model call is a
 * recipe-keyed experiment; a successful recipe answers every later call with no
 * network request and no payment.
 */
export class BenchStore {
	private budget: { ceilingUsd: number } | null = null;
	private stopped: BudgetStoppedError | null = null;

	constructor(
		private readonly db: AsyncDatabase,
		private readonly provider: ModelProvider,
	) {}

	/** Cap the run's spending in USD. Before each network call the bench sums the run's stored cost and this call's estimate. */
	setBudget(ceilingUsd: number): void {
		if (!(Number.isFinite(ceilingUsd) && ceilingUsd > 0)) throw new Error("bench budget ceiling must be a positive number of US dollars");
		this.budget = { ceilingUsd };
		this.stopped = null;
	}

	/** Throw the budget stop once it has happened, so a run whose variant process swallowed the error still ends. */
	throwIfStopped(): void {
		if (this.stopped) throw this.stopped;
	}

	async setRunStatus(runId: string, status: string): Promise<void> {
		await q.setRunStatus(this.db, runId, status);
	}

	/**
	 * Stop the run when this call would pass the ceiling. The experiment row
	 * stays pending with no attempt, every stored answer stays, and the run is
	 * recorded as stopped_at_budget.
	 */
	private async chargeOrStop(req: ModelCallRequest, experimentId: string): Promise<void> {
		const ceilingUsd = this.budget!.ceilingUsd;
		const runId = req.runId!;
		const price = await q.latestPrice(this.db, req.model.id);
		if (!price) throw new Error(`bench budget needs a price row for model '${req.model.id}' before it can price a call`);
		const spent = await q.runCost(this.db, runId);
		if (spent.unpriced > 0) throw new Error(`bench budget cannot price ${spent.unpriced} stored calls of run ${runId}: a model has no price row`);
		const inputBytes = Buffer.byteLength(req.system, "utf8") + Buffer.byteLength(req.user, "utf8");
		const estimateUsd = estimateCostUsd(inputBytes, req.model.settings.maxTokens, price);
		if (spent.usd + estimateUsd <= ceilingUsd) return;
		const detail = { ceilingUsd, spentUsd: spent.usd, estimateUsd, modelId: req.model.id };
		const now = new Date().toISOString();
		await q.insertBenchRow(this.db, "bench_event", {
			kind: "stopped_at_budget",
			experiment_id: experimentId,
			run_id: runId,
			detail_json: canonicalJson({ ceiling_usd: ceilingUsd, spent_usd: spent.usd, estimate_usd: estimateUsd, model_id: req.model.id }),
			at: now,
		});
		await q.setRunStatus(this.db, runId, "stopped_at_budget");
		this.stopped = new BudgetStoppedError(runId, detail);
		throw this.stopped;
	}

	async registerPrompt(role: string, text: string): Promise<string> {
		const sha = sha256Hex(text);
		await q.insertBenchRow(this.db, "bench_prompt", { sha256: sha, role, text });
		return sha;
	}

	registerModel(ref: ModelRef): ModelRow {
		const settingsJson = canonicalJson(ref.settings);
		return { model_id: ref.id, provider: ref.settings.provider, model_name: ref.settings.model, settings_json: settingsJson, settings_hash: sha256Hex(settingsJson) };
	}

	async ensureModel(ref: ModelRef): Promise<ModelRow> {
		const row = this.registerModel(ref);
		await q.insertBenchRow(this.db, "bench_model", { ...row });
		return row;
	}

	async registerPrices(prices: Array<{ modelId: string; effectiveFrom: string; input: number; cachedInput: number; cacheWrite: number; output: number; source?: string }>): Promise<void> {
		for (const p of prices) await q.insertBenchRow(this.db, "bench_price", { model_id: p.modelId, effective_from: p.effectiveFrom, input_usd_per_mtok: p.input, cached_input_usd_per_mtok: p.cachedInput, cache_write_usd_per_mtok: p.cacheWrite, output_usd_per_mtok: p.output, source: p.source });
	}

	/** Call the provider for one recipe, or return the stored answer when the recipe already succeeded. */
	async callModel(req: ModelCallRequest): Promise<ModelCallResult> {
		const modelRow = await this.ensureModel(req.model);
		const experimentId = recipeId({
			kind: req.kind,
			variant_id: req.variantId,
			prompt_sha256: req.promptSha256,
			model_id: modelRow.model_id,
			settings_hash: modelRow.settings_hash,
			input_text_sha256: req.inputTextSha256,
			input_render_sha256: req.renderSha256,
			draw: req.draw,
			bench_commit: req.benchCommit,
		});
		const now = new Date().toISOString();
		await q.insertBenchRow(this.db, "bench_experiment", {
			experiment_id: experimentId,
			kind: req.kind,
			variant_id: req.variantId,
			prompt_sha256: req.promptSha256,
			model_id: modelRow.model_id,
			input_text_sha256: req.inputTextSha256,
			input_render_sha256: req.renderSha256,
			draw: req.draw,
			bench_commit: req.benchCommit,
			created_at: now,
			status: "pending",
			answer_sha256: null,
			stop_reason: null,
		});
		const existing = await q.getExperiment(this.db, experimentId);
		if (existing?.status === "ok") {
			const ok = await q.getOkAttempt(this.db, experimentId);
			if (ok?.response_call_id) {
				const rawBody = await readStoredBody(this.db, ok.response_call_id);
				if (rawBody === undefined) throw new Error(`bench: wire store lacks the response of ${experimentId}`);
				const answer = this.provider.extractText(rawBody);
				const attempt = await q.nextAttemptNo(this.db, experimentId);
				await q.insertBenchRow(this.db, "bench_attempt", {
					experiment_id: experimentId,
					attempt,
					request_call_id: ok.request_call_id,
					response_call_id: ok.response_call_id,
					status: "dedupe_hit",
					http_status: null,
					error_class: null,
					seconds: 0,
					started_at: now,
				});
				await q.insertBenchRow(this.db, "bench_event", { kind: "dedupe_hit", experiment_id: experimentId, run_id: req.runId ?? null, detail_json: canonicalJson({ attempt }), at: now });
				return { experimentId, status: "ok", answer, cached: true, attempt, callId: null, seconds: 0 };
			}
		}

		if (this.budget !== null && req.runId) await this.chargeOrStop(req, experimentId);

		const attemptNo = await q.nextAttemptNo(this.db, experimentId);
		const callId = randomUUID();
		const startedAt = new Date();
		const t0 = Date.now();
		const response = await this.provider.complete({ settings: req.model.settings, system: req.system, user: req.user, userPrefixBytes: req.userPrefixBytes });
		const seconds = (Date.now() - t0) / 1000;
		const requestCallId = wireIds(callId).requestCallId;
		const responseCallId = wireIds(callId).responseCallId;
		await recordExchange(this.db, {
			experimentId,
			callId,
			chain: req.chainKey,
			timestamp: startedAt.toISOString(),
			requestBytes: Buffer.from(response.requestBody, "utf8"),
			responseBytes: Buffer.from(response.rawBody, "utf8"),
		});
		const usage = normalizeUsage(req.model.settings.provider, { usage: response.usage });
		await q.insertBenchRow(this.db, "bench_attempt", {
			experiment_id: experimentId,
			attempt: attemptNo,
			request_call_id: requestCallId,
			response_call_id: responseCallId,
			status: response.status,
			http_status: response.httpStatus,
			error_class: response.error ? response.error.split(":")[0]!.slice(0, 80) : null,
			seconds,
			started_at: startedAt.toISOString(),
			run_id: req.runId ?? null,
		});
		await q.insertBenchRow(this.db, "bench_usage", {
			experiment_id: experimentId,
			attempt: attemptNo,
			input_tokens: usage.inputTokens,
			cache_read_tokens: usage.cacheReadTokens,
			cache_write_tokens: usage.cacheWriteTokens,
			output_tokens: usage.outputTokens,
			reasoning_tokens: usage.reasoningTokens,
			cost_usd_reported: usage.costUsdReported,
			static_prefix_bytes: req.staticPrefixBytes,
			request_bytes: Buffer.byteLength(response.requestBody, "utf8"),
		});
		const answerSha = response.status === "ok" ? sha256Hex(response.text) : null;
		await q.setExperimentOutcome(this.db, experimentId, response.status, answerSha, response.finishReason);
		return {
			experimentId,
			status: response.status,
			answer: response.text,
			cached: false,
			attempt: attemptNo,
			callId,
			seconds,
		};
	}

	async attempts(experimentId: string): Promise<q.AttemptRow[]> {
		return q.getAttempts(this.db, experimentId);
	}
	async usage(experimentId: string): Promise<q.UsageRow[]> {
		return q.getUsage(this.db, experimentId);
	}
	async events(runId?: string): Promise<q.EventRow[]> {
		return q.listEvents(this.db, runId);
	}
	async votesForRun(runId: string): Promise<Awaited<ReturnType<typeof q.votesWithVariants>>> {
		return q.votesWithVariants(this.db, runId);
	}
	async wireCounts(): Promise<Awaited<ReturnType<typeof q.wireCounts>>> {
		return q.wireCounts(this.db);
	}
	async usageForRun(runId: string): Promise<Awaited<ReturnType<typeof q.usageForRun>>> {
		return q.usageForRun(this.db, runId);
	}
	async usageForExperimentsOfRun(runId: string): Promise<Awaited<ReturnType<typeof q.usageForExperimentsOfRun>>> {
		return q.usageForExperimentsOfRun(this.db, runId);
	}
	async textResults(runId: string): Promise<q.TextResultRow[]> {
		return q.textResultsForRun(this.db, runId);
	}

	/** Insert one row into one bench table; the table and column list live in bench-queries. */
	async insert(table: q.BenchTable, row: Record<string, unknown>): Promise<void> { await q.insertBenchRow(this.db, table, row); }
}
