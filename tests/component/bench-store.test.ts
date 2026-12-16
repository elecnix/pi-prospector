import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { tempDb, type TempDb } from "./helpers.js";
import { BenchStore } from "../../src/bench/store.js";
import { RecordedProvider } from "../../src/bench/provider.js";
import { LiveProvider } from "../../src/bench/live-provider.js";
import { readWireRecord } from "../../src/sync/wire-store.js";
import { redactHeaders } from "../../src/bench/wire.js";
import { renderWriterPrompt } from "../../src/bench/prompt.js";
import type { ModelSettings } from "../../src/bench/types.js";

let t: TempDb;
beforeEach(async () => {
	t = await tempDb();
});
afterEach(async () => {
	await t.close();
});

const MODEL: ModelSettings = { provider: "openrouter", model: "invented-model", maxTokens: 1000, temperature: 0 };
const MODEL_REF = { id: "m1", settings: MODEL };
const TEXT = "An invented text with a very simple sentence.";

function writerCall(promptSha: string, text: string, draw = 0, staticInstructions = "keep every fact") {
	const r = renderWriterPrompt({ system: "sys", staticInstructions, text });
	return {
		kind: "write" as const,
		variantId: "v-test",
		promptSha256: promptSha,
		model: MODEL_REF,
		inputTextSha256: "text-sha",
		system: r.system,
		user: r.user,
		renderSha256: r.renderSha256,
		staticPrefixBytes: r.staticPrefixBytes,
		draw,
		chainKey: "chain-v-test",
		benchCommit: "test",
	};
}

describe("BenchStore.callModel", () => {
	it("pays once per recipe, stores the exact wire bytes and logs the dedupe hit", async () => {
		const provider = new RecordedProvider([
			{ match: { model: "invented-model" }, text: "An invented text with a simple sentence.", usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 600 }, cost: 0.001 } },
		]);
		const store = new BenchStore(t.db, provider);
		const promptSha = await store.registerPrompt("writer", "sys\n\nkeep every fact");
		const first = await store.callModel(writerCall(promptSha, TEXT));
		assert.equal(first.status, "ok");
		assert.equal(first.cached, false);
		assert.equal(first.answer, "An invented text with a simple sentence.");
		assert.equal(provider.calls, 1);

		const second = await store.callModel(writerCall(promptSha, TEXT));
		assert.equal(second.cached, true);
		assert.equal(second.answer, first.answer);
		assert.equal(second.experimentId, first.experimentId);
		assert.equal(provider.calls, 1, "the second call must not reach the provider");

		const attempts = await store.attempts(first.experimentId);
		assert.equal(attempts.length, 2);
		assert.equal(attempts[0]!.status, "ok");
		assert.equal(attempts[1]!.status, "dedupe_hit");

		const reqBytes = await readWireRecord(t.db, attempts[0]!.request_call_id);
		const respBytes = await readWireRecord(t.db, attempts[0]!.response_call_id);
		assert.ok(reqBytes && respBytes);
		const req = JSON.parse(reqBytes.toString("utf8")) as { model: string; system: string; user: string };
		assert.equal(req.model, "invented-model");
		assert.ok(req.user.includes(TEXT));
		assert.equal(JSON.parse(respBytes.toString("utf8")).text, first.answer);

		const usage = await store.usage(first.experimentId);
		assert.equal(usage.length, 1);
		assert.equal(usage[0]!.cache_read_tokens, 600);
		assert.equal(usage[0]!.input_tokens, 1000);
		assert.equal(usage[0]!.cost_usd_reported, 0.001);

		const events = await store.events();
		assert.ok(events.some((e) => e.kind === "dedupe_hit" && e.experiment_id === first.experimentId));
	});

	it("treats new model settings under the same model id as a new recipe", async () => {
		const provider = new RecordedProvider([{ text: "first", usage: { prompt_tokens: 10, completion_tokens: 1 } }, { text: "second", usage: { prompt_tokens: 10, completion_tokens: 1 } }]);
		const store = new BenchStore(t.db, provider);
		const promptSha = await store.registerPrompt("writer", "sys\n\nkeep every fact");
		const call = (maxTokens: number) => ({ ...writerCall(promptSha, TEXT), model: { id: "m1", settings: { ...MODEL, maxTokens } } });
		const a = await store.callModel(call(1000));
		const b = await store.callModel(call(2000));
		assert.notEqual(a.experimentId, b.experimentId);
		assert.equal(provider.calls, 2);
		const again = await store.callModel(call(1000));
		assert.equal(again.cached, true);
		assert.equal(again.answer, "first");
	});

	it("treats a new text, a new draw and a new prompt as new recipes", async () => {
		const provider = new RecordedProvider([
			{ text: "one", usage: { prompt_tokens: 10, completion_tokens: 1 } },
			{ text: "two", usage: { prompt_tokens: 10, completion_tokens: 1 } },
			{ text: "three", usage: { prompt_tokens: 10, completion_tokens: 1 } },
			{ text: "four", usage: { prompt_tokens: 10, completion_tokens: 1 } },
		]);
		const store = new BenchStore(t.db, provider);
		const p1 = await store.registerPrompt("writer", "sys\n\nkeep every fact");
		const p2 = await store.registerPrompt("writer", "sys\n\nkeep every fact and number");
		const a = await store.callModel(writerCall(p1, TEXT));
		const b = await store.callModel(writerCall(p1, `${TEXT} More.`));
		const c = await store.callModel(writerCall(p1, TEXT, 1));
		const d = await store.callModel(writerCall(p2, TEXT));
		assert.equal(new Set([a.experimentId, b.experimentId, c.experimentId, d.experimentId]).size, 4);
		assert.equal(provider.calls, 4);
	});

	it("retries a failed call on the same experiment and reuses the success later", async () => {
		const provider = new RecordedProvider([
			{ status: "error", httpStatus: 500, error: "upstream failed" },
			{ text: "recovered", usage: { prompt_tokens: 20, completion_tokens: 2 } },
		]);
		const store = new BenchStore(t.db, provider);
		const promptSha = await store.registerPrompt("writer", "sys\n\nkeep every fact");
		const bad = await store.callModel(writerCall(promptSha, TEXT));
		assert.equal(bad.status, "error");
		assert.equal(provider.calls, 1);
		const good = await store.callModel(writerCall(promptSha, TEXT));
		assert.equal(good.status, "ok");
		assert.equal(good.cached, false);
		assert.equal(good.experimentId, bad.experimentId);
		assert.equal(provider.calls, 2);
		const attempts = await store.attempts(good.experimentId);
		assert.deepEqual(attempts.map((a) => [a.attempt, a.status]), [[1, "error"], [2, "ok"]]);
		const cached = await store.callModel(writerCall(promptSha, TEXT));
		assert.equal(cached.cached, true);
		assert.equal(cached.answer, "recovered");
		assert.equal(provider.calls, 2);
	});

	it("takes the stop reason of the latest attempt when a retry succeeds", async () => {
		const provider = new RecordedProvider([
			{ status: "empty", finishReason: "length", text: "" },
			{ text: "recovered", finishReason: "stop", usage: { prompt_tokens: 20, completion_tokens: 2 } },
		]);
		const store = new BenchStore(t.db, provider);
		const promptSha = await store.registerPrompt("writer", "sys\n\nkeep every fact");
		const first = await store.callModel(writerCall(promptSha, TEXT));
		assert.equal(first.status, "empty");
		const rowAfterFirst = (await t.db.prepare("SELECT status, stop_reason FROM bench_experiment WHERE experiment_id = ?").get(first.experimentId)) as { status: string; stop_reason: string | null };
		assert.equal(rowAfterFirst.stop_reason, "length");
		const second = await store.callModel(writerCall(promptSha, TEXT));
		assert.equal(second.status, "ok");
		const row = (await t.db.prepare("SELECT status, stop_reason FROM bench_experiment WHERE experiment_id = ?").get(first.experimentId)) as { status: string; stop_reason: string | null };
		assert.equal(row.status, "ok");
		assert.equal(row.stop_reason, "stop");
	});

	it("records a long shared prompt once in the wire store across texts of one model", async () => {
		const shared = "Shared guidance sentence with enough words to cut into blocks. ".repeat(120);
		const provider = new RecordedProvider([
			{ text: "r1", usage: { prompt_tokens: 100, completion_tokens: 1 } },
			{ text: "r2", usage: { prompt_tokens: 100, completion_tokens: 1 } },
		]);
		const store = new BenchStore(t.db, provider);
		const sha = await store.registerPrompt("writer", `sys\n\n${shared}`);
		const a = await store.callModel(writerCall(sha, "Text one is here and is long enough.", 0, shared));
		const b = await store.callModel(writerCall(sha, "Text two is here and is long enough.", 0, shared));
		assert.equal(a.status, "ok");
		assert.equal(b.status, "ok");
		const counts = await store.wireCounts();
		assert.ok(counts.blocks < counts.records, "blocks must be fewer than records");
		const bodies = await Promise.all((await store.attempts(a.experimentId)).concat(await store.attempts(b.experimentId)).map((x) => readWireRecord(t.db, x.request_call_id)));
		const rawRequests = bodies.reduce((s, x) => s + (x?.length ?? 0), 0);
		assert.ok(bodies.every((x) => x !== undefined && x.toString("utf8").includes(shared)), "both requests carry the shared prompt");
		assert.ok(counts.blockBytes < rawRequests, "dedupe must store fewer bytes than the raw requests");
		assert.ok(rawRequests > 2 * shared.length, "each request body holds the full shared prompt");
	});

	it("stores a live route exchange and its dedupe hit without the key value", async () => {
		const key = "invented-live-key-9999";
		const sent: Array<{ url: string; init: RequestInit }> = [];
		const answer = "An invented live rewrite.";
		const provider = new LiveProvider({
			env: { OLLAMA_ELECNIX_KEY: key },
			fetch: async (url: string | URL | Request, init?: RequestInit) => {
				sent.push({ url: String(url), init: init ?? {} });
				return new Response(JSON.stringify({ choices: [{ message: { content: answer }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 5 } }), { status: 200 });
			},
		});
		await provider.verify!({ ...MODEL, provider: "ollama" });
		const store = new BenchStore(t.db, provider);
		const promptSha = await store.registerPrompt("writer", "sys\n\nkeep every fact");
		const first = await store.callModel({ ...writerCall(promptSha, TEXT), model: { id: "m1", settings: { ...MODEL, provider: "ollama" } }, userPrefixBytes: 5 });
		assert.equal(first.status, "ok");
		assert.equal(first.answer, answer);
		assert.equal(sent.length, 1);
		assert.equal((sent[0]!.init.headers as Record<string, string>)["authorization"], `Bearer ${key}`);
		const again = await store.callModel({ ...writerCall(promptSha, TEXT), model: { id: "m1", settings: { ...MODEL, provider: "ollama" } }, userPrefixBytes: 5 });
		assert.equal(again.cached, true);
		assert.equal(again.answer, answer);
		assert.equal(sent.length, 1);

		const attempts = await store.attempts(first.experimentId);
		const reqBytes = await readWireRecord(t.db, attempts[0]!.request_call_id);
		const respBytes = await readWireRecord(t.db, attempts[0]!.response_call_id);
		assert.equal(reqBytes?.toString("utf8"), String(sent[0]!.init.body), "the wire record is the exact body sent");
		assert.ok(respBytes?.toString("utf8").includes(answer));
		const tables = [(await t.db.prepare("SELECT COUNT(*) AS n FROM bench_event WHERE detail_json LIKE ? OR run_id LIKE ?").get(`%${key}%`, `%${key}%`)) as { n: number }];
		assert.equal(tables[0]!.n, 0);
		for (const body of [reqBytes, respBytes]) assert.ok(!(body?.toString("utf8") ?? "").includes(key), "no wire record carries the key");
		for (const u of await store.usage(first.experimentId)) assert.ok(!JSON.stringify(u).includes(key));
	});

	it("withholds credential headers before a wire record is written", () => {
		const out = redactHeaders({ Authorization: "Bearer sk-secret", "x-api-key": "key", "Content-Type": "application/json", "x-amz-security-token": "tok" });
		assert.equal(out["Authorization"], "[withheld]");
		assert.equal(out["x-api-key"], "[withheld]");
		assert.equal(out["x-amz-security-token"], "[withheld]");
		assert.equal(out["Content-Type"], "application/json");
		assert.equal(redactHeaders({ "proxy-authorization": "Basic x", "x-goog-api-key": "k", "x-custom": "ok" })["proxy-authorization"], "[withheld]");
		assert.equal(redactHeaders({ "x-goog-api-key": "k" })["x-goog-api-key"], "[withheld]");
	});
});
