import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { tempDb, type TempDb } from "./helpers.js";
import { BenchStore } from "../../src/bench/store.js";
import type { ModelProvider, ProviderCallRequest, ProviderResponse } from "../../src/bench/provider.js";
import { normalizeUsage } from "../../src/bench/usage.js";
import { renderWriterPrompt } from "../../src/bench/prompt.js";
import { runFirstMatrix, FIRST_MATRIX_VARIANTS, type MatrixSettings } from "../../src/bench/matrix.js";
import type { VariantContext, VariantResult, VariantRunner } from "../../src/bench/variant-runner.js";
import type { ValeChecker, ValeSummary } from "../../src/bench/vale.js";
import { textSha256 } from "../../src/bench/hash.js";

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
class ScriptedProvider implements ModelProvider {
	readonly name = "scripted";
	calls = 0;
	async complete(req: ProviderCallRequest): Promise<ProviderResponse> {
		this.calls++;
		const requestBody = JSON.stringify({ model: req.settings.model, max_tokens: req.settings.maxTokens, system: req.system, user: req.user });
		let text: string;
		let finishReason = "stop";
		let usage: Record<string, unknown>;
		if (req.settings.model.startsWith("judge-") || req.settings.model.startsWith("pref-")) {
			const m = /Version A:\n\n([\s\S]*?)\n\n-----\n\nVersion B:\n\n([\s\S]*)$/.exec(req.user);
			const a = m?.[1] ?? "";
			const b = m?.[2] ?? "";
			if (req.settings.model.startsWith("pref-")) {
				const rewrite = b;
				const dropped = /[0-9]/.test(a) && !/[0-9]/.test(rewrite);
				text = JSON.stringify({
					items: {
						facts: { verdict: dropped ? "fail" : "pass", evidence: "checked" },
						degree: { verdict: "pass", evidence: "kept" },
						reasons: { verdict: "pass", evidence: "kept" },
						preamble: { verdict: "pass", evidence: "none" },
						formatting: { verdict: "na", evidence: "none" },
						order: { verdict: "pass", evidence: "kept" },
						paragraphs: { verdict: "pass", evidence: "kept" },
					},
				});
			} else {
				text = JSON.stringify({ better: b.length <= a.length ? "B" : "A", reason: "shorter" });
			}
			usage = { prompt_tokens: 400, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 300 } };
		} else {
			text = req.user.slice(req.user.lastIndexOf("\n\n") + 2).replaceAll("very ", "");
			usage = { prompt_tokens: 500, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 350 }, cost: 0.0005 };
		}
		return { status: text.trim() ? "ok" : "empty", httpStatus: 200, error: null, finishReason, text, rawBody: JSON.stringify({ text, usage }), usage, requestBody };
	}
	extractText(rawBody: string): string {
		return (JSON.parse(rawBody) as { text: string }).text;
	}
}

class FakeVale implements ValeChecker {
	async check(text: string): Promise<ValeSummary> {
		const bad = text.includes("very");
		return { passed: !bad, errors: 0, warnings: bad ? 1 : 0, suggestions: 0, totalAlerts: bad ? 1 : 0, byRule: bad ? { "ai-tells.FillerIntensifier": 1 } : {} };
	}
}

const runner: VariantRunner = {
	async run(ctx: VariantContext): Promise<VariantResult> {
		if (ctx.variant.name === "v0-copy") return { rewrite: ctx.text, rewrites: [ctx.text], trace: null };
		const r = await ctx.callModel({
			modelId: ctx.variant.writerModel ?? "writer-cheap",
			system: ctx.variant.systemPrompt,
			staticInstructions: ctx.variant.staticInstructions,
			text: ctx.text,
			draw: 0,
		});
		return { rewrite: r.text, rewrites: [r.text], trace: null };
	},
};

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
		const result = await runFirstMatrix(store, { ...opts, vale: new FakeVale(), runner });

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

		// Every vote row is stored with both orders per judge per pair.
		const votes = await store.votesForRun("first-run-test");
		assert.ok(votes.length >= 3 * 4 * 2 * 2);

		// Rerun the same matrix: every call is a dedupe hit.
		const rerun = await runFirstMatrix(store, { ...opts, vale: new FakeVale(), runner });
		assert.equal(provider.calls, callsAfterFirst, "a rerun of the same matrix must not call any model again");
		assert.equal(rerun.results.length, 3 * 4);
		const dedupeEvents = (await store.events()).filter((e) => e.kind === "dedupe_hit" && e.run_id === "first-run-test");
		assert.ok(dedupeEvents.length > 0);
	});

	it("declares the twelve variants of the first matrix with distinct axes", () => {
		assert.equal(FIRST_MATRIX_VARIANTS.length, 12);
		assert.equal(new Set(FIRST_MATRIX_VARIANTS.map((v) => v.name)).size, 12);
		assert.equal(FIRST_MATRIX_VARIANTS.find((v) => v.name === "v0-copy")!.writerModel, null);
		assert.equal(FIRST_MATRIX_VARIANTS.find((v) => v.name === "v1-reference")!.writerModel, "writer-reference");
		assert.equal(FIRST_MATRIX_VARIANTS.find((v) => v.name === "v8-other-family")!.axes["writer_model"], "second-family setting");
	});
});

