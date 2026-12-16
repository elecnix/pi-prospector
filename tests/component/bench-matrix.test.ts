import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { tempDb, type TempDb } from "./helpers.js";
import { BenchStore } from "../../src/bench/store.js";
import type { ModelProvider } from "../../src/bench/provider.js";
import type { VariantRunner } from "../../src/bench/variant-runner.js";
import { runFirstMatrix, FIRST_MATRIX_VARIANTS, type MatrixSettings } from "../../src/bench/matrix.js";
import { textSha256 } from "../../src/bench/hash.js";
import { copyAndCallRunner as runner, fakeVale as FakeVale, OfflineProvider as ScriptedProvider } from "./bench-fixtures.js";

let t: TempDb;
let tmp: string;
beforeEach(async () => {
	t = await tempDb();
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bench-matrix-"));
});
afterEach(async () => {
	await t.close();
	fs.rmSync(tmp, { recursive: true, force: true });
});

/** Deterministic provider: rewrites strip "very " and the judge prefers the rewrite when it is shorter. */
function corpusFixture(file: string): void {
	const lines: string[] = [];
	const kinds = ["card", "document", "pr_body", "commit_message"];
	for (let i = 0; i < 24; i++) {
		const kind = kinds[i % kinds.length]!;
		const text = i % 2 === 0 ? `Card ${i} has a very long opening sentence for a reader to read.` : `Card ${i} is plain and short enough for a busy reader who skims it.`;
		lines.push(
			JSON.stringify({
				text_id: `t${i}`,
				text_hash: textSha256(text),
				audience: "person",
				kind,
				format: "markdown",
				raw_chars: text.length,
				code_blocks: 0,
				text,
			}),
		);
	}
	fs.writeFileSync(file, lines.join("\n") + "\n");
}

describe("runFirstMatrix", () => {
	const settings = (provider: ModelProvider): MatrixSettings => ({
		runId: "first-run-test",
		label: "first matrix (test)",
		sampleId: "sample-test",
		seed: "seed-test",
		corpusPath: "",
		variants: FIRST_MATRIX_VARIANTS.filter((v) => ["v0-copy", "v2-plain-cheap", "v3-guidance"].includes(v.name)).map((v) => (v.name === "v2-plain-cheap" ? { ...v, writerModel: "writer-cheap" } : v)),
		models: [
			{ id: "writer-cheap", settings: { provider: "openrouter", model: "cheap-writer", maxTokens: 1000, temperature: 0 } },
			{ id: "judge-a", settings: { provider: "openrouter", model: "judge-a", maxTokens: 500, temperature: 0 } },
			{ id: "judge-b", settings: { provider: "openrouter", model: "judge-b", maxTokens: 500, temperature: 0 } },
			{ id: "pref-judge", settings: { provider: "openrouter", model: "pref-judge", maxTokens: 500, temperature: 0 } },
		],
		panel: [
			{ name: "judge-a", modelId: "judge-a" },
			{ name: "judge-b", modelId: "judge-b" },
		],
		preferenceJudge: { modelId: "pref-judge" },
		panelVersion: "panel-test-1",
		minVotes: 2,
		bootstrap: 20,
		perHalf: 2,
		benchCommit: "test",
	});

	it("runs writers, Vale, the preference rubric, the judge panel and the Elo fit, and a rerun spends nothing new", async () => {
		const corpusPath = path.join(tmp, "corpus.jsonl");
		corpusFixture(corpusPath);
		const provider = new ScriptedProvider();
		const store = new BenchStore(t.db, provider);
		const opts = { ...settings(provider), corpusPath };
		const result = await runFirstMatrix(store, { ...opts, vale: FakeVale, runner });

		assert.equal(result.texts, 4);
		assert.equal(result.variants.length, 3);
		assert.equal(result.results.length, 3 * 4);
		const callsAfterFirst = provider.calls;
		assert.ok(callsAfterFirst > 0);

		const v0 = result.summary.find((s) => s.variant === "v0-copy")!;
		const v3 = result.summary.find((s) => s.variant === "v3-guidance")!;
		assert.equal(v0.rewrites, 4);
		assert.equal(v3.valePassRate, 1, "the rewrite removes every 'very' and passes the fake checker");
		assert.ok(v3.wordsOut > 0);
		assert.equal(v0.valePassRate, 0.5, "half the originals fail the fake checker");

		const elo = result.elo;
		assert.ok(elo.ratings.length >= 2);
		const textRatings = elo.texts.length;
		assert.ok(textRatings >= 2);
		// The judge prefers the shorter rewrite, so the rewriting variants rate above the copy.
		const rate = Object.fromEntries(elo.ratings.map((r) => [r.variant, r.elo]));
		assert.ok(rate["v3-guidance"]! > rate["v0-copy"]!);

		const allUsage = await store.usageForExperimentsOfRun("first-run-test");
		const kinds = new Set(allUsage.map((u) => u.kind));
		assert.ok(kinds.has("write"), "writer usage is reported");
		assert.ok(kinds.has("prefer"), "preference judge usage is reported");
		assert.ok(kinds.has("judge"), "panel judge usage is reported");

		// Every vote row is stored with both orders per judge per pair.
		const votes = await store.votesForRun("first-run-test");
		assert.ok(votes.length >= 3 * 4 * 2 * 2);

		// Rerun the same matrix: every call is a dedupe hit.
		const rerun = await runFirstMatrix(store, { ...opts, vale: FakeVale, runner });
		assert.equal(provider.calls, callsAfterFirst, "a rerun of the same matrix must not call any model again");
		assert.equal(rerun.results.length, 3 * 4);
		const dedupeEvents = (await store.events()).filter((e) => e.kind === "dedupe_hit" && e.run_id === "first-run-test");
		assert.ok(dedupeEvents.length > 0);
	});

	it("names the call whose answer a multi-draw variant returned as its experiment", async () => {
		const corpusPath = path.join(tmp, "corpus.jsonl");
		corpusFixture(corpusPath);
		const provider = new ScriptedProvider();
		const store = new BenchStore(t.db, provider);
		const twoDrawRunner: VariantRunner = {
			async run(ctx) {
				const first = await ctx.callModel({ modelId: "writer-cheap", system: ctx.variant.systemPrompt, staticInstructions: ctx.variant.staticInstructions, text: ctx.text, draw: 0 });
				await ctx.callModel({ modelId: "writer-cheap", system: ctx.variant.systemPrompt, staticInstructions: "second draw", text: ctx.text, draw: 1 });
				return { rewrite: first.text, rewrites: [first.text], trace: null };
			},
		};
		const base = settings(provider);
		const result = await runFirstMatrix(store, {
			...base,
			runId: "two-draw-run",
			corpusPath,
			variants: [{ ...FIRST_MATRIX_VARIANTS.find((v) => v.name === "v3-guidance")!, name: "v11-two-draws" }],
			vale: FakeVale,
			runner: twoDrawRunner,
		});
		for (const r of result.results) {
			const row = (await t.db.prepare("SELECT answer_sha256 FROM bench_experiment WHERE experiment_id = ?").get(r.experiment_id)) as { answer_sha256: string };
			assert.equal(row.answer_sha256, r.rewrite_sha256, "experiment_id must be the call whose answer became the rewrite");
		}
	});

	it("keys sample rows and result rows by the hash of the text itself, even when the corpus declares another hash", async () => {
		const corpusPath = path.join(tmp, "declared-hash.jsonl");
		const lines = [0, 1, 2, 3].map((i) => {
			const text = i % 2 === 0 ? `Card ${i} has a very long opening sentence for a reader to read.` : `Card ${i} is plain and short enough for a busy reader who skims it.`;
			return JSON.stringify({ text_id: `t${i}`, text_hash: `declared-hash-${i}`, audience: "person", kind: i % 2 === 0 ? "card" : "document", format: "markdown", raw_chars: text.length, code_blocks: 0, text });
		});
		fs.writeFileSync(corpusPath, lines.join("\n") + "\n");
		const provider = new ScriptedProvider();
		const store = new BenchStore(t.db, provider);
		const base = settings(provider);
		await runFirstMatrix(store, { ...base, runId: "declared-hash-run", sampleId: "sample-declared", corpusPath, variants: FIRST_MATRIX_VARIANTS.filter((v) => v.name === "v2-plain-cheap"), vale: FakeVale, runner });
		const sampleRows = (await t.db.prepare("SELECT text_sha256 FROM bench_sample_text WHERE sample_id = ?").all("sample-declared")) as Array<{ text_sha256: string }>;
		const resultRows = (await t.db.prepare("SELECT DISTINCT text_sha256 FROM bench_text_result WHERE run_id = ?").all("declared-hash-run")) as Array<{ text_sha256: string }>;
		assert.equal(sampleRows.length, resultRows.length);
		assert.deepEqual(sampleRows.map((r) => r.text_sha256).sort(), resultRows.map((r) => r.text_sha256).sort());
	});

	it("rejects a corpus row that lacks a required field", async () => {
		const { loadCorpus } = await import("../../src/bench/matrix.js");
		const bad = path.join(tmp, "bad-corpus.jsonl");
		fs.writeFileSync(bad, JSON.stringify({ text_id: "x", text: "some text", audience: "person", kind: "card", format: "markdown", raw_chars: 100, code_blocks: 0 }) + "\n");
		assert.throws(() => loadCorpus(bad), /line 1 lacks valid/);
	});

	it("declares the twelve variants of the first matrix with distinct axes", () => {
		assert.equal(FIRST_MATRIX_VARIANTS.length, 12);
		assert.equal(new Set(FIRST_MATRIX_VARIANTS.map((v) => v.name)).size, 12);
		assert.equal(FIRST_MATRIX_VARIANTS.find((v) => v.name === "v0-copy")!.writerModel, null);
		assert.equal(FIRST_MATRIX_VARIANTS.find((v) => v.name === "v1-reference")!.writerModel, "writer-reference");
		assert.equal(FIRST_MATRIX_VARIANTS.find((v) => v.name === "v8-other-family")!.axes["writer_model"], "second-family setting");
	});
});

