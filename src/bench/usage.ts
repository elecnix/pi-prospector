import type { UsageCounts } from "./types.js";

function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function obj(v: unknown): Record<string, unknown> {
	return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

/**
 * Normalize the usage object of a provider response into one shape.
 * `inputTokens` is the total prompt tokens, cache read and cache write included, so
 * `uncachedInputTokens` is inputTokens minus the two cache counts.
 */
export function normalizeUsage(provider: string, raw: unknown): UsageCounts {
	const usage = obj(obj(raw)["usage"]);
	const empty: UsageCounts = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsdReported: null };
	const anthropicShape = "input_tokens" in usage || "output_tokens" in usage || "cache_read_input_tokens" in usage;
	const bedrockShape = !anthropicShape && ("inputTokens" in usage || "outputTokens" in usage) && !("prompt_tokens" in usage);
	if (provider === "anthropic" || provider === "bedrock" || anthropicShape || bedrockShape) {
		const cacheRead = anthropicShape ? num(usage["cache_read_input_tokens"]) : num(usage["cacheReadInputTokens"]);
		const cacheWrite = anthropicShape ? num(usage["cache_creation_input_tokens"]) : num(usage["cacheWriteInputTokens"]);
		const uncached = anthropicShape ? num(usage["input_tokens"]) : num(usage["inputTokens"]);
		const output = anthropicShape ? num(usage["output_tokens"]) : num(usage["outputTokens"]);
		return { ...empty, inputTokens: uncached + cacheRead + cacheWrite, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output };
	}
	const details = obj(usage["prompt_tokens_details"]);
	const completion = obj(usage["completion_tokens_details"]);
	const cost = usage["cost"];
	return {
		...empty,
		inputTokens: num(usage["prompt_tokens"]),
		cacheReadTokens: num(details["cached_tokens"]),
		cacheWriteTokens: 0,
		outputTokens: num(usage["completion_tokens"]),
		reasoningTokens: num(completion["reasoning_tokens"]),
		costUsdReported: typeof cost === "number" && Number.isFinite(cost) ? cost : null,
	};
}

export function uncachedInputTokens(u: UsageCounts): number {
	return Math.max(0, u.inputTokens - u.cacheReadTokens - u.cacheWriteTokens);
}

/** Share of input tokens the provider read from its prompt cache. */
export function hitRate(u: UsageCounts): number {
	return u.inputTokens > 0 ? u.cacheReadTokens / u.inputTokens : 0;
}
