import * as fs from "node:fs";
import { Check } from "typebox/value";
import { canonicalJson, sha256Hex, textSha256 } from "./hash.js";
import { BudgetStoppedError } from "./budget.js";
import { fitElo, type EloResult } from "./elo.js";
import {
	JUDGE_PROMPT_JS2,
	PREFERENCE_PROMPT,
	orderForVote,
	pairId,
	parseJudgeVerdict,
	parsePreferenceReply,
	renderJudgeUser,
	renderPreferenceUser,
	renderWriterPrompt,
	winnerFromVerdict,
} from "./prompt.js";
import { selectSample } from "./sample.js";
import type { BenchmarkDeps, MatrixSettings } from "./matrix-types.js";
import { CorpusRow as CorpusRowSchema, DERIVE_VERSION, type EloVote } from "./types.js";
import type { TextResultRow } from "../db/bench-queries.js";
import type { BenchStore, ModelRef } from "./store.js";
import type { VariantContext, VariantResult, VariantSpec } from "./variant-runner.js";
import type { ValeSummary } from "./vale.js";

export type { MatrixSettings, BenchmarkDeps } from "./matrix-types.js";

/** Generic writer prompts, written for this bench; no private corpus text belongs here. */
export const WRITER_SYSTEM =
	"You rewrite a text so that a busy reader understands it faster and more surely. Keep every fact, number, name and limit. Keep the strength and doubt of every claim. Reply with the rewritten text and nothing else.";

export const PROMPTS = {
	plain: "Rewrite the text below. Reply with the rewritten text only.",
	guidance:
		"Keep the order of ideas and the paragraphs of the original. Prefer short sentences and active verbs. Keep code spans, links and lists as they are. Do not add an introduction, a heading or a closing remark.",
	guidanceAndSignals: "Follow the signals that apply to this text and fix only what each signal names. Keep every term, noun and qualifier of the original.",
	keepLists: "Keep every listed term, noun, adjective, qualifier and definition word for word. Do not merge paragraphs.",
};

/** The twelve variants of the first matrix. Each is one variant program over a shared prelude. */
export const FIRST_MATRIX_VARIANTS: VariantSpec[] = [
	{ name: "v0-copy", axes: { axis: "anchor", flow: "copy" }, file: "v0-copy.program", writerModel: null, systemPrompt: WRITER_SYSTEM, staticInstructions: "", draws: 1, params: { flow: "copy" } },
	{ name: "v1-reference", axes: { axis: "anchor", flow: "one call" }, file: "v1-reference.program", writerModel: "writer-reference", systemPrompt: WRITER_SYSTEM, staticInstructions: PROMPTS.guidance, draws: 1, params: { flow: "one_call" } },
	{ name: "v2-plain-cheap", axes: { axis: "prompt", flow: "one call" }, file: "v2-plain-cheap.program", writerModel: "writer-cheap", systemPrompt: WRITER_SYSTEM, staticInstructions: PROMPTS.plain, draws: 1, params: { flow: "one_call" } },
	{ name: "v3-guidance", axes: { axis: "prompt", flow: "one call" }, file: "v3-guidance.program", writerModel: "writer-cheap", systemPrompt: WRITER_SYSTEM, staticInstructions: PROMPTS.guidance, draws: 1, params: { flow: "one_call" } },
	{ name: "v4-signals", axes: { axis: "prompt", flow: "signal brief" }, file: "v4-signals.program", writerModel: "writer-cheap", systemPrompt: WRITER_SYSTEM, staticInstructions: `${PROMPTS.guidance}\n${PROMPTS.guidanceAndSignals}`, draws: 1, params: { flow: "signal_brief" } },
	{ name: "v5-keep-lists", axes: { axis: "prompt", flow: "keep-lists" }, file: "v5-keep-lists.program", writerModel: "writer-cheap", systemPrompt: WRITER_SYSTEM, staticInstructions: `${PROMPTS.guidance}\n${PROMPTS.guidanceAndSignals}\n${PROMPTS.keepLists}`, draws: 1, params: { flow: "keep_lists" } },
	{ name: "v6-vale-retry", axes: { axis: "flow", flow: "vale retry" }, file: "v6-vale-retry.program", writerModel: "writer-cheap", systemPrompt: WRITER_SYSTEM, staticInstructions: `${PROMPTS.guidance}\n${PROMPTS.guidanceAndSignals}\n${PROMPTS.keepLists}`, draws: 1, params: { flow: "vale_retry", maxTries: 2 } },
	{ name: "v7-vale-gate", axes: { axis: "flow", flow: "vale gate" }, file: "v7-vale-gate.program", writerModel: "writer-cheap", systemPrompt: WRITER_SYSTEM, staticInstructions: `${PROMPTS.guidance}\n${PROMPTS.guidanceAndSignals}\n${PROMPTS.keepLists}`, draws: 1, params: { flow: "vale_gate" } },
	{ name: "v8-other-family", axes: { axis: "writer_model", writer_model: "second-family setting" }, file: "v8-other-family.program", writerModel: "writer-other-family", systemPrompt: WRITER_SYSTEM, staticInstructions: `${PROMPTS.guidance}\n${PROMPTS.guidanceAndSignals}\n${PROMPTS.keepLists}`, draws: 1, params: { flow: "one_call" } },
	{ name: "v9-low-effort", axes: { axis: "reasoning_effort", effort: "low" }, file: "v9-low-effort.program", writerModel: "writer-cheap-low", systemPrompt: WRITER_SYSTEM, staticInstructions: `${PROMPTS.guidance}\n${PROMPTS.guidanceAndSignals}\n${PROMPTS.keepLists}`, draws: 1, params: { flow: "one_call" } },
	{ name: "v10-medium-effort", axes: { axis: "reasoning_effort", effort: "medium" }, file: "v10-medium-effort.program", writerModel: "writer-cheap-medium", systemPrompt: WRITER_SYSTEM, staticInstructions: `${PROMPTS.guidance}\n${PROMPTS.guidanceAndSignals}\n${PROMPTS.keepLists}`, draws: 1, params: { flow: "one_call" } },
	{ name: "v11-two-draws", axes: { axis: "selection", flow: "two draws" }, file: "v11-two-draws.program", writerModel: "writer-cheap", systemPrompt: WRITER_SYSTEM, staticInstructions: `${PROMPTS.guidance}\n${PROMPTS.guidanceAndSignals}\n${PROMPTS.keepLists}`, draws: 2, params: { flow: "two_draws", temperature: 0.7 } },
];

export interface CorpusTextRow {
	text_id: string;
	text_hash: string;
	audience: string;
	kind: string;
	format: string;
	raw_chars: number;
	code_blocks: number;
	text: string;
}

/** Read one corpus JSONL file (fields of the owner's corpus plus the text itself). */
export function loadCorpus(path: string): CorpusTextRow[] {
	const rows: CorpusTextRow[] = [];
	const content = fs.readFileSync(path, "utf8");
	let lineNo = 0;
	for (const line of content.split("\n")) {
		lineNo++;
		if (!line.trim()) continue;
		const raw: unknown = JSON.parse(line);
		if (!Check(CorpusRowSchema, raw)) throw new Error(`bench: corpus ${path} line ${lineNo} lacks valid text_id, text_hash, audience, kind, format, raw_chars or code_blocks`);
		const row = raw as CorpusRowSchema;
		if (typeof (row as unknown as Record<string, unknown>)["text"] !== "string") throw new Error(`bench: corpus ${path} line ${lineNo} has no text`);
		const text = (row as unknown as Record<string, unknown>)["text"] as string;
		rows.push({ text_id: row.text_id, text_hash: row.text_hash, audience: row.audience, kind: row.kind, format: row.format, raw_chars: row.raw_chars, code_blocks: row.code_blocks, text });
	}
	return rows;
}

function words(text: string): number {
	return text.split(/\s+/).filter((w) => w.length > 0).length;
}

export interface VariantSummary {
	variant: string;
	rewrites: number;
	valePassRate: number;
	prefPassRate: number;
	elo: number | null;
	eloLow: number | null;
	eloHigh: number | null;
	inputTokens: number;
	cacheReadTokens: number;
	outputTokens: number;
	cacheHitRate: number;
	wordsOut: number;
}

export interface MatrixResult {
	runId: string;
	texts: number;
	variants: string[];
	results: TextResultRow[];
	elo: EloResult;
	summary: VariantSummary[];
	judgeCalls: number;
	dedupeHits: number;
}

/**
 * Run one matrix over a fixed sample: every variant rewrites every sampled text,
 * Vale and the preference judge score each rewrite, the panel judges each pair
 * in both orders, and the run ends with an Elo fit. Every call goes through the
 * recipe-keyed store, so a rerun reuses every stored answer.
 */
export async function runFirstMatrix(store: BenchStore, settings: MatrixSettings & BenchmarkDeps): Promise<MatrixResult> {
	const now = new Date().toISOString();
	const models = new Map<string, ModelRef>();
	for (const m of settings.models) models.set(m.id, m);
	const modelRef = (id: string): ModelRef => {
		const ref = models.get(id);
		if (!ref) throw new Error(`bench: model id '${id}' has no registration in the matrix settings`);
		return ref;
	};

	// 1. Sample the corpus: eligible owner-directed texts, half passing Vale and half failing.
	const corpus = loadCorpus(settings.corpusPath);
	const byHash = new Map(corpus.map((r) => [r.text_hash, r]));
	const selection = await selectSample(corpus, {
		seed: settings.seed,
		perHalf: settings.perHalf,
		status: async (row) => ((await settings.vale.check(byHash.get(row.text_hash)!.text)).passed ? "pass" : "fail"),
	});
	await store.insert("bench_run", { run_id: settings.runId, label: settings.label, sample_id: settings.sampleId, created_at: now, status: "running" });
	await store.setRunStatus(settings.runId, "running");
	await store.insert("bench_sample", { sample_id: settings.sampleId, seed: settings.seed, rule_json: canonicalJson({ perHalf: settings.perHalf ?? 8, kinds: ["card", "document", "pr_body", "small"] }), created_at: now });
	let orderNo = 0;
	for (const c of selection.chosen) {
		// Key the sample row by the hash of the text itself, the same key bench_text_result and the recipe use.
		const sampleTextSha = textSha256(byHash.get(c.row.text_hash)!.text);
		await store.insert("bench_sample_text", {
			sample_id: settings.sampleId,
			text_sha256: sampleTextSha,
			order_no: orderNo++,
			kind: c.row.kind,
			chars: Math.round(c.row.raw_chars),
			format: c.row.format,
			half: c.half,
		});
	}

	// 2. Register prompt, model and variant rows.
	const judgePromptSha = await store.registerPrompt("judge", JUDGE_PROMPT_JS2);
	const prefPromptSha = await store.registerPrompt("preference", PREFERENCE_PROMPT);
	for (const m of settings.models) await store.ensureModel(m);
	for (const v of settings.variants) {
		await store.insert("bench_variant", {
			variant_id: v.name,
			name: v.name,
			source_sha256: fs.existsSync(v.file) ? sha256Hex(fs.readFileSync(v.file)) : sha256Hex(canonicalJson({ name: v.name, axes: v.axes, params: v.params })),
			tool_commit: null,
			axes_json: canonicalJson(v.axes),
			created_at: now,
		});
		await store.insert("bench_run_variant", { run_id: settings.runId, variant_id: v.name });
	}

	const prefRef = modelRef(settings.preferenceJudge.modelId);
	const panel = settings.panel.map((j) => ({ name: j.name, ref: modelRef(j.modelId) }));

	// 3. Rewrite, score compliance, judge the preference rubric.
	const results: TextResultRow[] = [];
	const rewrites = new Map<string, string>();
	for (const variant of settings.variants) {
		for (const chosen of selection.chosen) {
			const row = byHash.get(chosen.row.text_hash)!;
			const originalSha = textSha256(row.text);
			const okCalls: Array<{ experimentId: string; text: string }> = [];
			const ctx: VariantContext = {
				variant,
				text: row.text,
				textSha256: originalSha,
				checkVale: (t) => settings.vale.check(t),
				callModel: async (req) => {
					const ref = modelRef(req.modelId);
					const promptSha = await store.registerPrompt("writer", `${req.system}\n\n${req.staticInstructions}`);
					const rendered = renderWriterPrompt({ system: req.system, staticInstructions: req.staticInstructions, text: req.text });
					const res = await store.callModel({
						kind: "write",
						variantId: variant.name,
						promptSha256: promptSha,
						model: ref,
						inputTextSha256: originalSha,
						system: rendered.system,
						user: rendered.user,
						renderSha256: rendered.renderSha256,
						staticPrefixBytes: rendered.staticPrefixBytes,
						draw: req.draw,
						chainKey: sha256Hex(canonicalJson({ variant: variant.name, model: ref.id, promptSha, draw: req.draw })),
						runId: settings.runId,
						benchCommit: settings.benchCommit,
						userPrefixBytes: rendered.staticPrefixBytes,
					});
					if (res.status === "ok") okCalls.push({ experimentId: res.experimentId, text: res.answer });
					return { text: res.answer, status: res.status, error: null };
				},
			};
			let out: VariantResult;
			try {
				out = await settings.runner.run(ctx);
			} catch (err) {
				store.throwIfStopped();
				if (err instanceof BudgetStoppedError) throw err;
				throw new Error(`bench: variant ${variant.name} failed on text ${row.text_id}: ${err instanceof Error ? err.message : String(err)}`);
			}
			store.throwIfStopped();
			const rewrite = out.rewrite;
			// A multi-draw variant makes several calls. The result names the call whose answer the runner returned.
			const writeExperiment = okCalls.find((c) => c.text === rewrite)?.experimentId ?? null;
			rewrites.set(`${variant.name}\u0000${originalSha}`, rewrite);
			const vale: ValeSummary = await settings.vale.check(rewrite);
			const prefUser = renderPreferenceUser(row.text, rewrite);
			const prefRes = await store.callModel({
				kind: "prefer",
				variantId: variant.name,
				promptSha256: prefPromptSha,
				model: prefRef,
				inputTextSha256: originalSha,
				system: PREFERENCE_PROMPT,
				user: prefUser,
				renderSha256: sha256Hex(canonicalJson({ system: PREFERENCE_PROMPT, user: prefUser })),
				staticPrefixBytes: Buffer.byteLength(PREFERENCE_PROMPT, "utf8"),
				draw: 0,
				chainKey: sha256Hex(canonicalJson({ kind: "prefer", model: prefRef.id, prompt: prefPromptSha, panel: settings.panelVersion })),
				runId: settings.runId,
				benchCommit: settings.benchCommit,
			});
			const pref = prefRes.status === "ok" ? parsePreferenceReply(prefRes.answer) : { items: {}, hardFail: true, softScore: 0, pass: false };
			const result: TextResultRow = {
				run_id: settings.runId,
				variant_id: variant.name,
				text_sha256: originalSha,
				experiment_id: writeExperiment ?? `untouched:${sha256Hex(canonicalJson({ variant: variant.name, text: originalSha }))}`,
				pref_experiment_id: prefRes.experimentId,
				rewrite_sha256: textSha256(rewrite),
				words_in: words(row.text),
				words_out: words(rewrite),
				vale_json: canonicalJson(vale),
				vale_pass: vale.passed ? 1 : 0,
				pref_json: canonicalJson(pref),
				pref_pass: pref.pass ? 1 : 0,
				derive_version: DERIVE_VERSION,
			};
			await store.insert("bench_text_result", { ...result });
			results.push(result);
		}
	}

	// 4. Judge every pair with the panel in both orders; the seeded coin orders the two calls.
	let judgeCalls = 0;
	for (const variant of settings.variants) {
		for (const chosen of selection.chosen) {
			const row = byHash.get(chosen.row.text_hash)!;
			const originalSha = textSha256(row.text);
			const tr = results.find((r) => r.variant_id === variant.name && r.text_sha256 === originalSha)!;
			const rewrite = rewrites.get(`${variant.name}\u0000${originalSha}`)!;
			const pid = pairId({ originalSha, rewriteSha: tr.rewrite_sha256, judgePromptSha, panelVersion: settings.panelVersion });
			await store.insert("bench_pair", {
				pair_id: pid,
				original_text_sha256: originalSha,
				rewrite_sha256: tr.rewrite_sha256,
				judge_prompt_sha256: judgePromptSha,
				panel_version: settings.panelVersion,
				writer_experiment_id: tr.experiment_id.startsWith("untouched:") ? null : tr.experiment_id,
			});
			for (const judge of panel) {
				const reading = 0;
				const first = orderForVote(settings.seed, pid, judge.name, reading);
				for (const ord of [first, (1 - first) as 0 | 1]) {
					const a = ord === 0 ? row.text : rewrite;
					const b = ord === 0 ? rewrite : row.text;
					const user = renderJudgeUser(a, b);
					const res = await store.callModel({
						kind: "judge",
						variantId: variant.name,
						promptSha256: judgePromptSha,
						model: judge.ref,
						inputTextSha256: originalSha,
						system: JUDGE_PROMPT_JS2,
						user,
						renderSha256: sha256Hex(canonicalJson({ system: JUDGE_PROMPT_JS2, user })),
						staticPrefixBytes: Buffer.byteLength(JUDGE_PROMPT_JS2, "utf8"),
						draw: 0,
						chainKey: sha256Hex(canonicalJson({ kind: "judge", model: judge.ref.id, prompt: judgePromptSha, panel: settings.panelVersion })),
						runId: settings.runId,
						benchCommit: settings.benchCommit,
					});
					judgeCalls++;
					const verdict = res.status === "ok" ? parseJudgeVerdict(res.answer) : null;
					await store.insert("bench_vote", {
						vote_id: sha256Hex(canonicalJson({ pair: pid, judge: judge.name, ord, reading })),
						pair_id: pid,
						judge_model_id: judge.ref.id,
						ord,
						reading,
						experiment_id: res.experimentId,
						winner: winnerFromVerdict(verdict, ord),
						reason: null,
						seconds: res.seconds,
						cost_usd: null,
					});
				}
			}
		}
	}

	// 5. Fit Elo over the run's votes, one vote per (variant, text, judge, order, reading).
	const voteRows = await store.votesForRun(settings.runId);
	const seen = new Set<string>();
	const agg = new Map<string, EloVote>();
	const voteIds: string[] = [];
	for (const v of voteRows) {
		const dedupeKey = `${v.variant_id}\u0000${v.text_sha256}\u0000${v.vote_id}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		voteIds.push(v.vote_id);
		if (v.winner === null) continue;
		const key = `${v.variant_id}\u0000${v.text_sha256}`;
		const cur = agg.get(key) ?? { variant: v.variant_id, text: v.text_sha256, votesFor: 0, votes: 0 };
		cur.votes += 1;
		if (v.winner === "rewrite") cur.votesFor += 1;
		agg.set(key, cur);
	}
	const elo = fitElo([...agg.values()], { minVotes: settings.minVotes ?? 60, bootstrap: settings.bootstrap ?? 300, seed: 7 });
	const votesSha = sha256Hex(canonicalJson([...new Set(voteIds)].sort()));
	const fitId = sha256Hex(canonicalJson({ votesSha, methodVersion: elo.methodVersion, params: elo.params }));
	await store.insert("bench_elo_fit", {
		fit_id: fitId,
		votes_sha256: votesSha,
		method_version: elo.methodVersion,
		params_json: canonicalJson(elo.params),
		ratings_json: canonicalJson({ ratings: elo.ratings, texts: elo.texts }),
		interval_json: canonicalJson(elo.ratings.map((r) => ({ variant: r.variant, low: r.eloLow, high: r.eloHigh }))),
		created_at: now,
	});

	// 6. Summary of measures per variant.
	const usage = await store.usageForRun(settings.runId);
	const summary: VariantSummary[] = settings.variants.map((variant) => {
		const mine = results.filter((r) => r.variant_id === variant.name);
		const writerUse = usage.filter((u) => u.kind === "write" && u.variant_id === variant.name);
		const input = writerUse.reduce((s, u) => s + u.input_tokens, 0);
		const cacheRead = writerUse.reduce((s, u) => s + u.cache_read_tokens, 0);
		const rating = elo.ratings.find((r) => r.variant === variant.name);
		return {
			variant: variant.name,
			rewrites: mine.length,
			valePassRate: mine.length ? mine.filter((r) => r.vale_pass === 1).length / mine.length : 0,
			prefPassRate: mine.length ? mine.filter((r) => r.pref_pass === 1).length / mine.length : 0,
			elo: rating?.elo ?? null,
			eloLow: rating?.eloLow ?? null,
			eloHigh: rating?.eloHigh ?? null,
			inputTokens: input,
			cacheReadTokens: cacheRead,
			outputTokens: writerUse.reduce((s, u) => s + u.output_tokens, 0),
			cacheHitRate: input > 0 ? cacheRead / input : 0,
			wordsOut: mine.reduce((s, r) => s + r.words_out, 0),
		};
	});
	await store.setRunStatus(settings.runId, "complete");
	const events = await store.events(settings.runId);
	return {
		runId: settings.runId,
		texts: selection.chosen.length,
		variants: settings.variants.map((v) => v.name),
		results,
		elo,
		summary,
		judgeCalls,
		dedupeHits: events.filter((e) => e.kind === "dedupe_hit").length,
	};
}
