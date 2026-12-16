import { Type, type Static } from "typebox";

/** Version of the Elo method and of the derivation code recorded beside results. */
export const METHOD_VERSION = "elo-1";
export const DERIVE_VERSION = "bench-1";

export const RecipeKey = Type.Object({
	kind: Type.Union([Type.Literal("write"), Type.Literal("judge"), Type.Literal("prefer")]),
	variant_id: Type.String(),
	prompt_sha256: Type.String(),
	model_id: Type.String(),
	settings_hash: Type.String(),
	input_text_sha256: Type.String(),
	input_render_sha256: Type.String(),
	draw: Type.Integer(),
	bench_commit: Type.String(),
});
export type RecipeKey = Static<typeof RecipeKey>;

export const UsageCounts = Type.Object({
	inputTokens: Type.Integer(),
	cacheReadTokens: Type.Integer(),
	cacheWriteTokens: Type.Integer(),
	outputTokens: Type.Integer(),
	reasoningTokens: Type.Integer(),
	costUsdReported: Type.Union([Type.Number(), Type.Null()]),
});
export type UsageCounts = Static<typeof UsageCounts>;

export const ModelSettings = Type.Object(
	{
		provider: Type.String(),
		model: Type.String(),
		maxTokens: Type.Integer(),
		effort: Type.Optional(Type.String()),
		temperature: Type.Optional(Type.Number()),
		seed: Type.Optional(Type.Integer()),
		routing: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
		/** OpenAI-compatible base URL of a live route; the route default when absent. */
		baseUrl: Type.Optional(Type.String()),
		/** Name of the environment variable that holds the route key. Never the key. */
		keyEnv: Type.Optional(Type.String()),
		/** AWS region of a Bedrock call. */
		region: Type.Optional(Type.String()),
		/** AWS profile name of a Bedrock call. Never a key. */
		profile: Type.Optional(Type.String()),
		/** OpenRouter routing restricted to zero-data-retention endpoints. */
		zeroDataRetention: Type.Optional(Type.Boolean()),
		/** Put prompt-cache breakpoints on the request body where the route takes them. */
		cacheBreakpoint: Type.Optional(Type.Boolean()),
		timeoutSeconds: Type.Optional(Type.Number()),
	},
	{ additionalProperties: false },
);
export type ModelSettings = Static<typeof ModelSettings>;

export const ProviderResponse = Type.Object({
	status: Type.Union([Type.Literal("ok"), Type.Literal("empty"), Type.Literal("error")]),
	httpStatus: Type.Union([Type.Integer(), Type.Null()]),
	error: Type.Union([Type.String(), Type.Null()]),
	finishReason: Type.Union([Type.String(), Type.Null()]),
	text: Type.String(),
	rawBody: Type.String(),
	requestBody: Type.String(),
	usage: Type.Unknown(),
});
export type ProviderResponse = Static<typeof ProviderResponse>;

export const CorpusRow = Type.Object({
	text_id: Type.String(),
	text_hash: Type.String(),
	audience: Type.String(),
	kind: Type.String(),
	format: Type.String(),
	raw_chars: Type.Number(),
	code_blocks: Type.Number(),
});
export type CorpusRow = Static<typeof CorpusRow>;

export const EloVote = Type.Object({
	variant: Type.String(),
	text: Type.String(),
	votesFor: Type.Integer(),
	votes: Type.Integer(),
});
export type EloVote = Static<typeof EloVote>;
