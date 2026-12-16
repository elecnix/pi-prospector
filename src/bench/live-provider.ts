import { canonicalJson } from "./hash.js";
import { extractTextFromBody, type ModelProvider, type ProviderCallRequest } from "./provider.js";
import type { ModelSettings, ProviderResponse } from "./types.js";

/** One live route of the bench: where it posts, which variable holds its key, and what the route accepts. */
export interface LiveRoute {
	baseUrl: string | null;
	keyEnv: string | null;
	cacheBreakpoint: boolean;
	zeroDataRetention: boolean;
	routing: boolean;
}

export const LIVE_ROUTES: Record<"ollama" | "openrouter" | "bedrock", LiveRoute> = {
	ollama: { baseUrl: "https://ollama.com/v1", keyEnv: "OLLAMA_ELECNIX_KEY", cacheBreakpoint: false, zeroDataRetention: false, routing: false },
	openrouter: { baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY", cacheBreakpoint: true, zeroDataRetention: true, routing: true },
	bedrock: { baseUrl: null, keyEnv: null, cacheBreakpoint: true, zeroDataRetention: false, routing: false },
};

export type LiveRouteName = keyof typeof LIVE_ROUTES;

export function isLiveRoute(name: string): name is LiveRouteName {
	return Object.prototype.hasOwnProperty.call(LIVE_ROUTES, name);
}

const KEY_NAME = /^[A-Z][A-Z0-9_]*$/;
const CACHE_CONTROL = { cache_control: { type: "ephemeral" } };
const CACHE_POINT = { cachePoint: { type: "default" } };
const DEFAULT_TIMEOUT_SECONDS = 300;

function isLoopback(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

/**
 * What stops a set of model settings from reaching its live route, or null when
 * the settings fit. Every message names a settings field, never a credential.
 */
export function liveSettingsProblem(settings: Partial<ModelSettings>): string | null {
	const provider = settings.provider ?? "";
	if (!isLiveRoute(provider)) return `provider '${provider}' is no live route (ollama, openrouter, bedrock)`;
	const route = LIVE_ROUTES[provider];
	if (settings.cacheBreakpoint !== undefined && typeof settings.cacheBreakpoint !== "boolean") return "cacheBreakpoint must be true or false";
	if (settings.cacheBreakpoint === true && !route.cacheBreakpoint) return `provider ${provider} takes no cache breakpoint; remove cacheBreakpoint`;
	if (settings.zeroDataRetention !== undefined && typeof settings.zeroDataRetention !== "boolean") return "zeroDataRetention must be true or false";
	if (settings.zeroDataRetention === true && !route.zeroDataRetention) return `provider ${provider} offers no zero-data-retention routing; remove zeroDataRetention`;
	if (settings.routing !== undefined && !route.routing) return `provider ${provider} takes no routing field`;
	if (settings.keyEnv !== undefined) {
		if (!KEY_NAME.test(settings.keyEnv)) return "keyEnv must name an environment variable, in upper case letters, digits and underscores; the bench never takes a key value";
		if (route.keyEnv === null) return `provider ${provider} reads its credential through the AWS profile named in profile; remove keyEnv`;
	}
	if (settings.baseUrl !== undefined) {
		if (route.baseUrl === null) return `provider ${provider} posts to the Amazon Bedrock endpoint of its region; remove baseUrl`;
		let url: URL;
		try {
			url = new URL(settings.baseUrl);
		} catch {
			return "baseUrl must be a URL";
		}
		if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) return "baseUrl must be an https URL, or http on a loopback address";
	}
	if (provider === "bedrock") {
		if (settings.region === undefined || settings.region === "") return "provider bedrock needs region";
		if (settings.profile === undefined || settings.profile === "") return "provider bedrock needs profile, the AWS profile name";
		if (settings.seed !== undefined) return "provider bedrock takes no seed";
	}
	if (settings.timeoutSeconds !== undefined && !(typeof settings.timeoutSeconds === "number" && Number.isFinite(settings.timeoutSeconds) && settings.timeoutSeconds > 0)) return "timeoutSeconds must be a positive number";
	return null;
}

/** The name of the environment variable a route reads its key from: never the value. */
export function credentialVariable(settings: ModelSettings): string | null {
	if (!isLiveRoute(settings.provider)) return null;
	const route = LIVE_ROUTES[settings.provider];
	if (route.keyEnv === null) return null;
	return settings.keyEnv ?? route.keyEnv;
}

/** Split a rendered user message at a byte boundary into its static prefix and the text after it. */
function splitAtBytes(user: string, bytes: number | undefined): [string, string] {
	if (bytes === undefined || bytes <= 0) return ["", user];
	const buf = Buffer.from(user, "utf8");
	if (bytes >= buf.length) return [user, ""];
	// Never cut inside a multi-byte character: a UTF-8 continuation byte at the split point moves the cut back to the start of that character.
	let cut = bytes;
	while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--;
	return [buf.subarray(0, cut).toString("utf8"), buf.subarray(cut).toString("utf8")];
}

/** The OpenAI-compatible chat completions body for the Ollama Cloud and OpenRouter routes. */
export function chatCompletionsBody(req: ProviderCallRequest): Record<string, unknown> {
	const s = req.settings;
	const cache = s.cacheBreakpoint === true;
	const [prefix, rest] = splitAtBytes(req.user, req.userPrefixBytes);
	let system: unknown = req.system;
	let user: unknown = req.user;
	if (cache) {
		system = [{ type: "text", text: req.system, ...CACHE_CONTROL }];
		user = prefix.length > 0 ? [{ type: "text", text: prefix, ...CACHE_CONTROL }, { type: "text", text: rest }] : [{ type: "text", text: req.user }];
	}
	const body: Record<string, unknown> = {
		model: s.model,
		max_tokens: s.maxTokens,
		messages: [
			{ role: "system", content: system },
			{ role: "user", content: user },
		],
	};
	if (s.effort !== undefined) body["reasoning_effort"] = s.effort;
	if (s.temperature !== undefined) body["temperature"] = s.temperature;
	if (s.seed !== undefined) body["seed"] = s.seed;
	if (s.provider === "openrouter") {
		const provider: Record<string, unknown> = { ...(s.routing ?? {}) };
		if (s.zeroDataRetention === true) provider["zdr"] = true;
		if (Object.keys(provider).length > 0) body["provider"] = provider;
	}
	return body;
}

/** The Amazon Bedrock Converse request for one call. */
export function converseInput(req: ProviderCallRequest): Record<string, unknown> {
	const s = req.settings;
	const cache = s.cacheBreakpoint === true;
	const [prefix, rest] = splitAtBytes(req.user, req.userPrefixBytes);
	const system: Array<Record<string, unknown>> = [{ text: req.system }];
	if (cache) system.push(CACHE_POINT);
	const content: Array<Record<string, unknown>> = [];
	if (cache && prefix.length > 0) {
		content.push({ text: prefix }, CACHE_POINT, { text: rest });
	} else {
		content.push({ text: req.user });
	}
	const inferenceConfig: Record<string, unknown> = { maxTokens: s.maxTokens };
	if (s.temperature !== undefined) inferenceConfig["temperature"] = s.temperature;
	const input: Record<string, unknown> = {
		modelId: s.model,
		system,
		messages: [{ role: "user", content }],
		inferenceConfig,
	};
	if (s.effort !== undefined) input["additionalModelRequestFields"] = { reasoning_effort: s.effort };
	return input;
}

export interface BedrockSender {
	send(input: Record<string, unknown>): Promise<unknown>;
}

export interface LiveDeps {
	env?: Record<string, string | undefined>;
	fetch?: typeof fetch;
	/** Build a sender for the Bedrock Converse call; tests swap this for a fake. */
	bedrock?: (settings: ModelSettings) => Promise<BedrockSender>;
}

async function defaultBedrockSender(settings: ModelSettings): Promise<BedrockSender> {
	const [{ BedrockRuntimeClient, ConverseCommand }, { fromIni }] = await Promise.all([
		import("@aws-sdk/client-bedrock-runtime"),
		import("@aws-sdk/credential-providers"),
	]);
	const client = new BedrockRuntimeClient({ region: settings.region, credentials: fromIni({ profile: settings.profile }) });
	return {
		send: async (input: Record<string, unknown>) => client.send(new ConverseCommand(input as never)),
	};
}

function errorResponse(requestBody: string, httpStatus: number | null, error: string, rawBody = ""): ProviderResponse {
	return { status: "error", httpStatus, error, finishReason: null, text: "", rawBody, requestBody, usage: null };
}

function readJson(raw: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function errorMessageOf(parsed: Record<string, unknown> | null): string {
	if (!parsed) return "";
	const err = parsed["error"];
	if (typeof err === "string") return err.slice(0, 200);
	if (err !== null && typeof err === "object") {
		const message = (err as Record<string, unknown>)["message"];
		if (typeof message === "string") return message.slice(0, 200);
	}
	const message = parsed["message"];
	return typeof message === "string" ? message.slice(0, 200) : "";
}

/**
 * The live provider for the three paid routes. Credentials come from the
 * environment variable named in the settings, or from the AWS profile the
 * settings name, and never appear in a request body, a record or an error.
 */
export class LiveProvider implements ModelProvider {
	readonly name = "live";
	private readonly env: Record<string, string | undefined>;
	private readonly fetchImpl: typeof fetch;
	private readonly bedrockFactory: (settings: ModelSettings) => Promise<BedrockSender>;

	constructor(deps: LiveDeps = {}) {
		this.env = deps.env ?? process.env;
		this.fetchImpl = deps.fetch ?? globalThis.fetch;
		this.bedrockFactory = deps.bedrock ?? defaultBedrockSender;
	}

	/** Fail before any call when the settings cannot reach their route or its credential variable is empty. */
	async verify(settings: ModelSettings): Promise<void> {
		const problem = liveSettingsProblem(settings);
		if (problem) throw new Error(`bench live model '${settings.model}': ${problem}`);
		const variable = credentialVariable(settings);
		if (variable !== null && (this.env[variable] ?? "") === "") {
			throw new Error(`live route ${settings.provider} needs its key in environment variable ${variable}`);
		}
	}

	async complete(req: ProviderCallRequest): Promise<ProviderResponse> {
		const problem = liveSettingsProblem(req.settings);
		if (problem) return errorResponse("", null, `bench live model '${req.settings.model}': ${problem}`);
		if (req.settings.provider === "bedrock") return this.completeBedrock(req);
		return this.completeChat(req);
	}

	private async completeChat(req: ProviderCallRequest): Promise<ProviderResponse> {
		const route = LIVE_ROUTES[req.settings.provider as LiveRouteName];
		const variable = credentialVariable(req.settings);
		if (variable === null) return errorResponse("", null, `live route ${req.settings.provider} has no credential variable`);
		const key = this.env[variable] ?? "";
		if (key === "") return errorResponse("", null, `live route ${req.settings.provider} needs its key in environment variable ${variable}`);
		const body = canonicalJson(chatCompletionsBody(req));
		const base = (req.settings.baseUrl ?? route.baseUrl ?? "").replace(/\/+$/, "");
		const url = `${base}/chat/completions`;
		const timeoutSeconds = req.settings.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
		let response: Response;
		try {
			response = await this.fetchImpl(url, {
				method: "POST",
				headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
				body,
				signal: AbortSignal.timeout(timeoutSeconds * 1000),
			});
		} catch (err) {
			return errorResponse(body, null, `${req.settings.provider} request failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
		}
		let raw: string;
		try {
			raw = await response.text();
		} catch (err) {
			return errorResponse(body, response.status, `${req.settings.provider} response body failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
		}
		if (!response.ok) {
			const message = errorMessageOf(readJson(raw));
			return errorResponse(body, response.status, `${req.settings.provider} answered HTTP ${response.status}${message ? `: ${message}` : ""}`, raw);
		}
		const parsed = readJson(raw);
		if (!parsed) return errorResponse(body, response.status, `${req.settings.provider} answered with a body that is not a JSON object`, raw);
		const choices = parsed["choices"];
		const first = Array.isArray(choices) && choices.length > 0 && choices[0] !== null && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : null;
		const finishReason = typeof first?.["finish_reason"] === "string" ? (first["finish_reason"] as string) : null;
		const text = extractTextFromBody(raw);
		return { status: text.trim() ? "ok" : "empty", httpStatus: response.status, error: null, finishReason, text, rawBody: raw, requestBody: body, usage: parsed["usage"] ?? null };
	}

	private async completeBedrock(req: ProviderCallRequest): Promise<ProviderResponse> {
		const input = converseInput(req);
		const body = canonicalJson(input);
		let sender: BedrockSender;
		try {
			sender = await this.bedrockFactory(req.settings);
		} catch (err) {
			return errorResponse(body, null, `bedrock client failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
		}
		const timeoutSeconds = req.settings.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
		let answer: unknown;
		try {
			answer = await sender.send({ ...input, abortSignal: AbortSignal.timeout(timeoutSeconds * 1000) });
		} catch (err) {
			const e = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
			const status = typeof e.$metadata?.httpStatusCode === "number" ? e.$metadata.httpStatusCode : null;
			return errorResponse(body, status, `bedrock answered ${e.name ?? "error"}: ${(e.message ?? String(err)).slice(0, 200)}`);
		}
		const raw = canonicalJson(asJsonObject(answer));
		const parsed = asJsonObject(answer);
		const stopReason = typeof parsed["stopReason"] === "string" ? (parsed["stopReason"] as string) : null;
		const text = extractTextFromBody(raw);
		return { status: text.trim() ? "ok" : "empty", httpStatus: 200, error: null, finishReason: stopReason, text, rawBody: raw, requestBody: body, usage: parsed["usage"] ?? null };
	}

	extractText(rawBody: string): string {
		return extractTextFromBody(rawBody);
	}
}

/** The SDK answer as a plain JSON object, so the wire record holds exactly what the bench reads. */
function asJsonObject(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object") return {};
	return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}
