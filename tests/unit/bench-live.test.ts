import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LiveProvider, LiveDeps, chatCompletionsBody, converseInput, liveSettingsProblem, LIVE_ROUTES } from "../../src/bench/live-provider.js";
import { extractTextFromBody, providerFromSpec } from "../../src/bench/provider.js";
import { normalizeUsage } from "../../src/bench/usage.js";
import type { ModelSettings } from "../../src/bench/types.js";

/** An invented key. No real credential appears in this file. */
const OLLAMA_KEY = "invented-key-ollama-0000";
const OPENROUTER_KEY = "invented-key-openrouter-1111";
const SYSTEM = "You rewrite a text. Reply with the rewritten text only.";
const PREFIX = "Keep every fact.\n\n-----\n\n";
const TEXT = "An invented text with one sentence for the test.";
const USER = `${PREFIX}${TEXT}`;

type Sent = { url: string; init: RequestInit };

function fakeFetch(status: number, body: unknown, sent: Sent[], delayBody?: string): LiveDeps["fetch"] {
	return async (input: string | URL | Request, init?: RequestInit) => {
		sent.push({ url: String(input), init: init ?? {} });
		const text = delayBody ?? JSON.stringify(body);
		return new Response(text, { status, headers: { "content-type": "application/json" } });
	};
}

const env = (): Record<string, string | undefined> => ({ OLLAMA_ELECNIX_KEY: OLLAMA_KEY, OPENROUTER_API_KEY: OPENROUTER_KEY });

function req(settings: Partial<ModelSettings>, top: { system?: string; user?: string; userPrefixBytes?: number } = {}) {
	return {
		settings: { provider: "ollama", model: "invented-model", maxTokens: 256, ...settings } as ModelSettings,
		system: top.system ?? SYSTEM,
		user: top.user ?? USER,
		userPrefixBytes: top.userPrefixBytes ?? Buffer.byteLength(PREFIX, "utf8"),
	};
}

function headersOf(sent: Sent[]): Record<string, string> {
	return sent[0]!.init.headers as Record<string, string>;
}

describe("LiveProvider on the Ollama Cloud route", () => {
	it("sends one chat completion with a bearer key read by name, and stores the exact body it sent", async () => {
		const sent: Sent[] = [];
		const provider = new LiveProvider({ env: env(), fetch: fakeFetch(200, { choices: [{ message: { content: "An invented rewrite." }, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 5 } }, sent) });
		const r = await provider.complete(req({ effort: "low", temperature: 0, seed: 7, maxTokens: 200 }));
		assert.equal(r.status, "ok");
		assert.equal(r.text, "An invented rewrite.");
		assert.equal(r.finishReason, "stop");
		assert.equal(r.httpStatus, 200);
		assert.equal(sent.length, 1);
		assert.equal(sent[0]!.url, "https://ollama.com/v1/chat/completions");
		assert.equal(sent[0]!.init.method, "POST");
		assert.equal(headersOf(sent)["authorization"], `Bearer ${OLLAMA_KEY}`);
		assert.equal(headersOf(sent)["content-type"], "application/json");
		const body = JSON.parse(String(sent[0]!.init.body)) as Record<string, unknown>;
		assert.equal(body["model"], "invented-model");
		assert.equal(body["max_tokens"], 200);
		assert.equal(body["reasoning_effort"], "low");
		assert.equal(body["temperature"], 0);
		assert.equal(body["seed"], 7);
		assert.deepEqual(body["messages"], [
			{ role: "system", content: SYSTEM },
			{ role: "user", content: USER },
		]);
		assert.equal(r.requestBody, String(sent[0]!.init.body), "the wire record must hold the bytes sent");
		assert.deepEqual(r.usage, { prompt_tokens: 40, completion_tokens: 5 });
		assert.equal(provider.extractText(r.rawBody), "An invented rewrite.");
	});

	it("reads a key named in keyEnv, and never a value written in the settings", async () => {
		const sent: Sent[] = [];
		const provider = new LiveProvider({ env: { BENCH_TEST_KEY: "invented-named-key" }, fetch: fakeFetch(200, { choices: [{ message: { content: "ok" } }] }, sent) });
		const r = await provider.complete(req({ keyEnv: "BENCH_TEST_KEY" }));
		assert.equal(r.status, "ok");
		assert.equal(headersOf(sent)["authorization"], "Bearer invented-named-key");
		const bad = req({ keyEnv: "sk-invented-value-lowercase" });
		assert.match(liveSettingsProblem(bad.settings) ?? "", /keyEnv must name an environment variable/);
		const refused = await provider.complete(bad);
		assert.equal(refused.status, "error");
		assert.match(refused.error ?? "", /keyEnv must name/);
	});

	it("refuses to call when the key variable is empty, and names the variable", async () => {
		const sent: Sent[] = [];
		const provider = new LiveProvider({ env: { OLLAMA_ELECNIX_KEY: "" }, fetch: fakeFetch(200, {}, sent) });
		await assert.rejects(provider.verify!(req({}).settings), /environment variable OLLAMA_ELECNIX_KEY/);
		const r = await provider.complete(req({}));
		assert.equal(r.status, "error");
		assert.match(r.error ?? "", /OLLAMA_ELECNIX_KEY/);
		assert.equal(sent.length, 0, "no request leaves without a key");
	});

	it("keeps the key out of every string the bench stores", async () => {
		const sent: Sent[] = [];
		const provider = new LiveProvider({ env: env(), fetch: fakeFetch(401, { error: { message: "Unauthorized" } }, sent) });
		const denied = await provider.complete(req({}));
		const ok = await provider.complete(req({}));
		for (const r of [denied, ok]) {
			for (const field of [r.requestBody, r.rawBody, r.text, r.error ?? ""]) assert.ok(!field.includes(OLLAMA_KEY), "a stored string carries the key");
		}
		assert.equal(denied.status, "error");
		assert.equal(denied.httpStatus, 401);
		assert.match(denied.error ?? "", /HTTP 401/);
		assert.equal(denied.text, "");
		assert.equal(ok.rawBody, '{"error":{"message":"Unauthorized"}}', "the response body is stored as it came");
	});

	it("returns an error response when the response body fails after the headers arrive", async () => {
		const provider = new LiveProvider({
			env: env(),
			fetch: async () => new Response(new ReadableStream({ start(c) { c.error(new Error("socket reset")); } }), { status: 200 }),
		});
		const r = await provider.complete(req({}));
		assert.equal(r.status, "error");
		assert.match(r.error ?? "", /response body failed: socket reset/);
		assert.equal(r.text, "");
		assert.equal(r.httpStatus, 200);
	});

	it("treats a non-2xx status as an error, and an unparsable or empty answer as no rewrite", async () => {
		const p1 = new LiveProvider({ env: env(), fetch: fakeFetch(429, "rate limited, try later", [], "<html>busy</html>") });
		const limited = await p1.complete(req({}));
		assert.equal(limited.status, "error");
		assert.equal(limited.httpStatus, 429);
		assert.equal(limited.rawBody, "<html>busy</html>");
		const p2 = new LiveProvider({ env: env(), fetch: fakeFetch(200, { choices: [{ message: { content: "  " }, finish_reason: "length" }] }, []) });
		const empty = await p2.complete(req({}));
		assert.equal(empty.status, "empty");
		assert.equal(empty.finishReason, "length");
		const p3 = new LiveProvider({ env: env(), fetch: fakeFetch(200, { choices: [] }, []) });
		assert.equal((await p3.complete(req({}))).status, "empty");
	});
});

describe("LiveProvider on the OpenRouter route", () => {
	it("adds zero-data-retention routing only when the setting asks for it", async () => {
		const sent: Sent[] = [];
		const provider = new LiveProvider({ env: env(), fetch: fakeFetch(200, { choices: [{ message: { content: "a" } }], usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 6 } } }, sent) });
		await provider.complete(req({ provider: "openrouter", zeroDataRetention: true }));
		await provider.complete(req({ provider: "openrouter" }));
		await provider.complete(req({ provider: "openrouter", routing: { order: ["invented-provider"], allow_fallbacks: false } }));
		const bodies = sent.map((s) => JSON.parse(String(s.init.body)) as Record<string, unknown>);
		assert.equal(sent[0]!.url, "https://openrouter.ai/api/v1/chat/completions");
		assert.equal(headersOf(sent)["authorization"], `Bearer ${OPENROUTER_KEY}`);
		assert.deepEqual(bodies[0]!["provider"], { zdr: true });
		assert.equal("provider" in bodies[1]!, false);
		assert.deepEqual(bodies[2]!["provider"], { order: ["invented-provider"], allow_fallbacks: false });
		const u = normalizeUsage("openrouter", { usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 6 } } });
		assert.equal(u.inputTokens, 10);
		assert.equal(u.cacheReadTokens, 6);
	});

	it("rejects zero-data-retention routing on a route that offers none", () => {
		assert.match(liveSettingsProblem(req({ zeroDataRetention: true }).settings) ?? "", /ollama offers no zero-data-retention routing/);
		assert.match(liveSettingsProblem(req({ provider: "bedrock", region: "eu-west-1", profile: "invented", zeroDataRetention: true }).settings) ?? "", /bedrock offers no zero-data-retention routing/);
		assert.equal(liveSettingsProblem(req({ provider: "openrouter", zeroDataRetention: true }).settings), null);
	});
});

describe("cache breakpoints on the request body", () => {
	it("puts one at the end of the system block and one at the end of the static instructions on OpenRouter", () => {
		const on = chatCompletionsBody(req({ provider: "openrouter", cacheBreakpoint: true }));
		const messages = on["messages"] as Array<{ role: string; content: unknown }>;
		const mark = { cache_control: { type: "ephemeral" } };
		assert.deepEqual(messages[0], { role: "system", content: [{ type: "text", text: SYSTEM, ...mark }] });
		assert.deepEqual(messages[1], { role: "user", content: [{ type: "text", text: PREFIX, ...mark }, { type: "text", text: TEXT }] });
		const off = chatCompletionsBody(req({ provider: "openrouter" }));
		assert.deepEqual((off["messages"] as Array<{ content: unknown }>)[1]!.content, USER);
		const withoutPrefix = chatCompletionsBody(req({ provider: "openrouter", cacheBreakpoint: true }, { userPrefixBytes: 0 }));
		assert.deepEqual((withoutPrefix["messages"] as Array<{ content: unknown }>)[1]!.content, [{ type: "text", text: USER }]);
	});

	it("never cuts a multi-byte character at a byte offset inside it", () => {
		const body = chatCompletionsBody(req({ provider: "openrouter", cacheBreakpoint: true }, { user: "é is a letter.", userPrefixBytes: 1 }));
		const messages = body["messages"] as Array<{ role: string; content: unknown }>;
		assert.deepEqual(messages[1]!.content, [{ type: "text", text: "é is a letter." }]);
	});

	it("keeps the cached blocks first, so two texts share every byte before the text itself", () => {
		const settings = { provider: "openrouter" as const, cacheBreakpoint: true };
		const a = JSON.stringify(chatCompletionsBody(req(settings, { user: `${PREFIX}Text one.` })));
		const b = JSON.stringify(chatCompletionsBody(req(settings, { user: `${PREFIX}Text two.` })));
		const shared = a.indexOf("Text one.");
		assert.ok(shared > 0);
		assert.equal(a.slice(0, shared), b.slice(0, shared), "every byte before the text must match");
	});

	it("is refused on a route that takes no breakpoint", () => {
		assert.match(liveSettingsProblem(req({ cacheBreakpoint: true }).settings) ?? "", /ollama takes no cache breakpoint/);
		assert.equal(liveSettingsProblem(req({ cacheBreakpoint: false }).settings), null);
	});

	it("becomes cachePoint blocks on the Bedrock Converse request", () => {
		const input = converseInput(req({ provider: "bedrock", region: "eu-west-1", profile: "invented", cacheBreakpoint: true, effort: "medium", temperature: 0.5, maxTokens: 99 }));
		assert.deepEqual(input["system"], [{ text: SYSTEM }, { cachePoint: { type: "default" } }]);
		assert.deepEqual(input["messages"], [{ role: "user", content: [{ text: PREFIX }, { cachePoint: { type: "default" } }, { text: TEXT }] }]);
		assert.deepEqual(input["inferenceConfig"], { maxTokens: 99, temperature: 0.5 });
		assert.deepEqual(input["additionalModelRequestFields"], { reasoning_effort: "medium" });
		assert.equal(input["modelId"], "invented-model");
		const off = converseInput(req({ provider: "bedrock", region: "eu-west-1", profile: "invented" }));
		assert.deepEqual(off["system"], [{ text: SYSTEM }]);
		assert.deepEqual(off["messages"], [{ role: "user", content: [{ text: USER }] }]);
		assert.equal("additionalModelRequestFields" in off, false);
	});
});

describe("LiveProvider on the Bedrock route", () => {
	it("builds the client from the profile and region named in the settings, and reads the Converse answer", async () => {
		const inputs: Array<Record<string, unknown>> = [];
		const made: Array<{ region?: string; profile?: string }> = [];
		const provider = new LiveProvider({
			env: {},
			bedrock: async (s) => {
				made.push({ region: s.region, profile: s.profile });
				return {
					send: async (input: Record<string, unknown>) => {
						inputs.push(input);
						return { output: { message: { role: "assistant", content: [{ text: "An invented Converse answer." }] } }, stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16, cacheReadInputTokens: 20, cacheWriteInputTokens: 0 } };
					},
				};
			},
		});
		const r = await provider.complete(req({ provider: "bedrock", region: "us-east-1", profile: "bench-test-profile", cacheBreakpoint: true }));
		assert.equal(r.status, "ok");
		assert.equal(r.text, "An invented Converse answer.");
		assert.equal(r.finishReason, "end_turn");
		assert.deepEqual(made, [{ region: "us-east-1", profile: "bench-test-profile" }]);
		assert.ok(inputs[0]!["abortSignal"] instanceof AbortSignal, "the Bedrock call carries the timeout signal");
		assert.equal("abortSignal" in JSON.parse(r.requestBody), false, "the stored body leaves the signal out");
		assert.deepEqual((inputs[0]!["system"] as unknown[])[1], { cachePoint: { type: "default" } });
		assert.equal((JSON.parse(r.requestBody) as { modelId: string }).modelId, "invented-model");
		assert.deepEqual(r.usage, { inputTokens: 12, outputTokens: 4, totalTokens: 16, cacheReadInputTokens: 20, cacheWriteInputTokens: 0 });
		assert.equal(provider.extractText(r.rawBody), "An invented Converse answer.");
	});

	it("names the missing region or profile before any call", () => {
		assert.match(liveSettingsProblem(req({ provider: "bedrock", profile: "p" }).settings) ?? "", /bedrock needs region/);
		assert.match(liveSettingsProblem(req({ provider: "bedrock", region: "r" }).settings) ?? "", /bedrock needs profile/);
	});
});

describe("live settings checks", () => {
	it("refuse a base URL that is not https, unless it is a loopback address", () => {
		assert.match(liveSettingsProblem(req({ baseUrl: "http://example.com/v1" }).settings) ?? "", /https URL/);
		assert.equal(liveSettingsProblem(req({ baseUrl: "http://127.0.0.1:11434/v1" }).settings), null);
		assert.equal(liveSettingsProblem(req({ baseUrl: "https://example.com/v1" }).settings), null);
	});

	it("refuse routing and seed on routes that take none", () => {
		assert.match(liveSettingsProblem(req({ routing: { order: ["x"] } }).settings) ?? "", /ollama takes no routing/);
		assert.match(liveSettingsProblem(req({ provider: "bedrock", region: "r", profile: "p", seed: 1 }).settings) ?? "", /bedrock takes no seed/);
	});

	it("returns null for a provider name that only exists on Object.prototype", async () => {
		const { credentialVariable } = await import("../../src/bench/live-provider.js");
		assert.equal(credentialVariable({ provider: "constructor", model: "m", maxTokens: 1 }), null);
		assert.equal(credentialVariable({ provider: "toString", model: "m", maxTokens: 1 }), null);
		assert.equal(credentialVariable({ provider: "ollama", model: "m", maxTokens: 1 }), "OLLAMA_ELECNIX_KEY");
	});

	it("name the three live routes and their default key variables", () => {
		assert.deepEqual(Object.keys(LIVE_ROUTES), ["ollama", "openrouter", "bedrock"]);
		assert.equal(LIVE_ROUTES.ollama.keyEnv, "OLLAMA_ELECNIX_KEY");
		assert.equal(LIVE_ROUTES.openrouter.keyEnv, "OPENROUTER_API_KEY");
		assert.equal(LIVE_ROUTES.bedrock.keyEnv, null);
	});

	it("build a live provider from its route name and read the Converse text shape back", async () => {
		assert.ok(providerFromSpec("ollama", {}) instanceof LiveProvider);
		assert.ok(providerFromSpec("bedrock", {}) instanceof LiveProvider);
		assert.throws(() => providerFromSpec("anthropic", {}), /no provider named 'anthropic'/);
		assert.equal(extractTextFromBody('{"output":{"message":{"content":[{"text":"a"},{"text":"b"}]}}}'), "ab");
	});
});
