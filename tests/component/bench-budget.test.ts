import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { tempDb, type TempDb } from "./helpers.js";
import { BenchStore } from "../../src/bench/store.js";
import { RecordedProvider } from "../../src/bench/provider.js";
import { estimateCostUsd, BudgetStoppedError } from "../../src/bench/budget.js";
import type { PriceRow } from "../../src/db/bench-queries.js";
import { runFirstMatrix, FIRST_MATRIX_VARIANTS, type MatrixSettings } from "../../src/bench/matrix.js";
import { textSha256 } from "../../src/bench/hash.js";
import { copyAndCallRunner as runner, fakeVale as FakeVale, OfflineProvider as ScriptedProvider } from "./bench-fixtures.js";
import type { ModelSettings } from "../../src/bench/types.js";

let t: TempDb;
let tmp: string;
beforeEach(async () => {
	t = await tempDb();
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bench-budget-"));
});
afterEach(async () => {
	await t.close();
	fs.rmSync(tmp, { recursive: true, force: true });
});

const MODEL: ModelSettings = { provider: "ollama", model: "invented-model", maxTokens: 1000 };
const REF = { id: "m1", settings: MODEL };
const PRICE = { modelId: "m1", effectiveFrom: "2026-01-01T00:00:00Z", input: 1, cachedInput: 0.1, cacheWrite: 1.25, output: 2 };

function call(promptSha: string, text: string, runId = "budget-run") {
	return {
		kind: "write" as const,
		variantId: "v-test",
		promptSha256: promptSha,
		model: REF,
		inputTextSha256: textSha256(text),
		system: "Rewrite the text.",
		user: `Static guidance.\n\n-----\n\n${text}`,
		renderSha256: "render",
		staticPrefixBytes: 17,
		draw: 0,
		chainKey: "chain-v-test",
		runId,
		benchCommit: "test",
	};
}

async function usageWith(promptTokens: number, completionTokens: number): Promise<RecordedProvider> {
	return new RecordedProvider([{ text: "An invented rewrite.", usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } }]);
}

function priceRow(input: number, cacheWrite: number, output: number): PriceRow {
	return { model_id: "m1", effective_from: "2026-01-01T00:00:00Z", input_usd_per_mtok: input, cached_input_usd_per_mtok: 0.1, cache_write_usd_per_mtok: cacheWrite, output_usd_per_mtok: output };
}

describe("estimateCostUsd", () => {
	it("prices input bytes over three tokens at the higher of input and cache-write rate, and the full output budget", () => {
		// 300 bytes is 100 tokens: 100 at 1.25 plus 1000 at 2, in millionths of a dollar.
		assert.equal(estimateCostUsd(300, 1000, priceRow(1, 1.25, 2)), (100 * 1.25 + 1000 * 2) / 1_000_000);
		const noCache = priceRow(3, 1, 2);
		assert.equal(estimateCostUsd(301, 10, noCache), (101 * 3 + 10 * 2) / 1_000_000);
	});
});

describe("BenchStore with a budget ceiling", () => {
	it("stops before the call that would pass the ceiling, records stopped_at_budget, and keeps the stored answer", async () => {
		const provider = new RecordedProvider([
			{ text: "An invented rewrite one.", usage: { prompt_tokens: 1000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 600 } } },
			{ text: "An invented rewrite two.", usage: { prompt_tokens: 1000, completion_tokens: 500 } },
		]);
		const store = new BenchStore(t.db, provider);
		await store.registerPrices([PRICE]);
		store.setBudget(0.003);
		const promptSha = await store.registerPrompt("writer", "Rewrite the text.");
		await store.insert("bench_run", { run_id: "budget-run", label: "budget (test)", sample_id: "s", created_at: new Date().toISOString(), status: "running" });

		const first = await store.callModel(call(promptSha, "Text one is long enough for the bench."));
		assert.equal(first.status, "ok");
		assert.equal(provider.calls, 1);
		// 400 uncached at $1 plus 600 cached at $0.1 plus 500 out at $2, per million.
		const spent = (400 * 1 + 600 * 0.1 + 500 * 2) / 1_000_000;
		assert.ok(Math.abs(spent - 0.00146) < 1e-12);

		await assert.rejects(() => store.callModel(call(promptSha, "Text two is long enough for the bench.")), (err: unknown) => {
			assert.ok(err instanceof BudgetStoppedError);
			assert.match(err.message, /stopped_at_budget/);
			assert.match(err.message, /0\.003/);
			return true;
		});
		assert.equal(provider.calls, 1, "the call that would pass the ceiling must not reach the provider");

		const events = (await store.events("budget-run")).filter((e) => e.kind === "stopped_at_budget");
		assert.equal(events.length, 1);
		const detail = JSON.parse(events[0]!.detail_json ?? "{}") as { ceiling_usd: number; spent_usd: number; estimate_usd: number; model_id: string };
		assert.equal(detail.ceiling_usd, 0.003);
		assert.ok(Math.abs(detail.spent_usd - spent) < 1e-12);
		assert.ok(detail.estimate_usd > 0);
		assert.equal(detail.model_id, "m1");
		const run = (await t.db.prepare("SELECT status FROM bench_run WHERE run_id = ?").get("budget-run")) as { status: string };
		assert.equal(run.status, "stopped_at_budget");

		// The first answer stays stored: asking for its recipe again is a dedupe hit with no provider call and no new charge.
		const again = await store.callModel(call(promptSha, "Text one is long enough for the bench."));
		assert.equal(again.cached, true);
		assert.equal(again.answer, "An invented rewrite one.");
		assert.equal(provider.calls, 1);
		// The stopped recipe has no attempt row yet; it runs when a higher ceiling allows it.
		const stopped = await store.attempts((await store.events("budget-run")).find((e) => e.kind === "stopped_at_budget")!.experiment_id!);
		assert.equal(stopped.length, 0);
		store.setBudget(1);
		const next = await store.callModel(call(promptSha, "Text two is long enough for the bench."));
		assert.equal(next.status, "ok");
		assert.equal(provider.calls, 2);
		await store.setRunStatus("budget-run", "complete");
		const done = (await t.db.prepare("SELECT status FROM bench_run WHERE run_id = ?").get("budget-run")) as { status: string };
		assert.equal(done.status, "complete");
	});

	it("refuses to call a model that has no price row, before any network call", async () => {
		const provider = await usageWith(10, 1);
		const store = new BenchStore(t.db, provider);
		store.setBudget(5);
		const promptSha = await store.registerPrompt("writer", "Rewrite the text.");
		await assert.rejects(() => store.callModel(call(promptSha, "Text one is long enough for the bench.")), /price row/);
		assert.equal(provider.calls, 0);
	});

	it("charges nothing and stops nothing when no budget is set", async () => {
		const provider = new RecordedProvider([
			{ text: "An invented rewrite one.", usage: { prompt_tokens: 10, completion_tokens: 1 } },
			{ text: "An invented rewrite two.", usage: { prompt_tokens: 10, completion_tokens: 1 } },
		]);
		const store = new BenchStore(t.db, provider);
		await store.registerPrices([PRICE]);
		const promptSha = await store.registerPrompt("writer", "Rewrite the text.");
		assert.equal((await store.callModel(call(promptSha, "A text."))).status, "ok");
		assert.equal((await store.callModel(call(promptSha, "Another text."))).status, "ok");
		assert.equal(provider.calls, 2);
	});
});

describe("a matrix run under a ceiling", () => {
	function corpusFixture(file: string): void {
		const lines: string[] = [];
		const kinds = ["card", "document", "pr_body", "commit_message"];
		for (let i = 0; i < 24; i++) {
			const text = i % 2 === 0 ? `Card ${i} has a very long opening sentence for a reader to read.` : `Card ${i} is plain and short enough for a busy reader who skims it.`;
			lines.push(JSON.stringify({ text_id: `t${i}`, text_hash: textSha256(text), audience: "person", kind: kinds[i % 4]!, format: "markdown", raw_chars: text.length, code_blocks: 0, text }));
		}
		fs.writeFileSync(file, lines.join("\n") + "\n");
	}

	const settings = (corpusPath: string): MatrixSettings => ({
		runId: "budget-matrix-run",
		label: "budget matrix (test)",
		sampleId: "sample-budget",
		seed: "seed-budget",
		corpusPath,
		variants: FIRST_MATRIX_VARIANTS.filter((v) => ["v0-copy", "v2-plain-cheap", "v3-guidance"].includes(v.name)),
		models: [
			{ id: "writer-cheap", settings: { provider: "ollama", model: "cheap-writer", maxTokens: 1000, temperature: 0 } },
			{ id: "judge-a", settings: { provider: "ollama", model: "judge-a", maxTokens: 500, temperature: 0 } },
			{ id: "pref-judge", settings: { provider: "ollama", model: "pref-judge", maxTokens: 500, temperature: 0 } },
		],
		panel: [{ name: "judge-a", modelId: "judge-a" }],
		preferenceJudge: { modelId: "pref-judge" },
		panelVersion: "panel-test-1",
		minVotes: 2,
		bootstrap: 0,
		perHalf: 1,
		benchCommit: "test",
	});

	const PRICES = ["writer-cheap", "judge-a", "pref-judge"].map((modelId) => ({ modelId, effectiveFrom: "2026-01-01T00:00:00Z", input: 1, cachedInput: 0.1, cacheWrite: 1.25, output: 2 }));

	it("stops at the ceiling, keeps the stored answers, and a rerun with a higher ceiling continues from them", async () => {
		const corpusPath = path.join(tmp, "corpus.jsonl");
		corpusFixture(corpusPath);
		const provider = new ScriptedProvider();
		const store = new BenchStore(t.db, provider);
		await store.registerPrices(PRICES);
		// Each preference call costs $0.00015 and is estimated near $0.0014, and a writer call is estimated near $0.00223. After both preference calls the spent total is $0.0003, and $0.0003 plus the writer estimate passes this ceiling.
		store.setBudget(0.0025);
		await assert.rejects(() => runFirstMatrix(store, { ...settings(corpusPath), vale: FakeVale, runner }), BudgetStoppedError);
		const callsAtStop = provider.calls;
		assert.equal(callsAtStop, 2, "the two preference calls fit under the ceiling and the writer call after them does not");

		const run = (await t.db.prepare("SELECT status FROM bench_run WHERE run_id = ?").get("budget-matrix-run")) as { status: string };
		assert.equal(run.status, "stopped_at_budget");
		const events = await store.events("budget-matrix-run");
		assert.equal(events.filter((e) => e.kind === "stopped_at_budget").length, 1);
		const partial = (await t.db.prepare("SELECT COUNT(*) AS n FROM bench_text_result WHERE run_id = ?").get("budget-matrix-run")) as { n: number };
		assert.ok(partial.n >= 1, "the rewrites already scored stay stored");
		const usageBefore = (await t.db.prepare("SELECT COUNT(*) AS n FROM bench_usage").get()) as { n: number };
		assert.equal(usageBefore.n, callsAtStop);

		store.setBudget(1000);
		const resumed = await runFirstMatrix(store, { ...settings(corpusPath), vale: FakeVale, runner });
		assert.equal(resumed.results.length, 3 * 2);
		const eventsAfter = await store.events("budget-matrix-run");
		assert.ok(eventsAfter.filter((e) => e.kind === "dedupe_hit").length >= 1, "the resumed run reused the earlier answers");
		const done = (await t.db.prepare("SELECT status FROM bench_run WHERE run_id = ?").get("budget-matrix-run")) as { status: string };
		assert.equal(done.status, "complete");
	});
});
