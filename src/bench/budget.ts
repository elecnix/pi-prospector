import type { PriceRow } from "../db/bench-queries.js";

/** Tokens a byte of prompt is assumed to make when the bench estimates a call. Three bytes per token overestimates a text. */
export const ESTIMATE_BYTES_PER_TOKEN = 3;

/**
 * The cost a call is expected to reach before it is sent: the prompt bytes over
 * three tokens at the higher of the input and cache-write rate, and the whole
 * output budget at the output rate. Every input token is priced as a cache
 * write, so a cache read can only bring the bill below the estimate.
 */
export function estimateCostUsd(inputBytes: number, maxTokens: number, price: PriceRow): number {
	const tokens = Math.ceil(inputBytes / ESTIMATE_BYTES_PER_TOKEN);
	const inputRate = Math.max(price.input_usd_per_mtok, price.cache_write_usd_per_mtok);
	return (tokens * inputRate + maxTokens * price.output_usd_per_mtok) / 1_000_000;
}

/** Thrown when the next call would pass the run's budget ceiling. The run is recorded as stopped_at_budget. */
export class BudgetStoppedError extends Error {
	constructor(
		readonly runId: string,
		readonly detail: { ceilingUsd: number; spentUsd: number; estimateUsd: number; modelId: string },
	) {
		super(
			`bench run ${runId} stopped_at_budget: spent $${detail.spentUsd.toFixed(6)} of the $${detail.ceilingUsd.toFixed(6)} ceiling, and the next call to model '${detail.modelId}' is estimated at $${detail.estimateUsd.toFixed(6)}`,
		);
		this.name = "BudgetStoppedError";
	}
}
