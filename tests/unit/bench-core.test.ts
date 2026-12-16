import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, recipeId, sha256Hex, textSha256 } from "../../src/bench/hash.js";
import {
	JUDGE_PROMPT_JS2,
	PREFERENCE_ITEMS,
	PREFERENCE_PROMPT,
	orderForVote,
	pairId,
	parseJudgeVerdict,
	parsePreferenceReply,
	renderJudgeUser,
	renderPreferenceUser,
	renderWriterPrompt,
	winnerFromVerdict,
} from "../../src/bench/prompt.js";
import { hitRate, normalizeUsage, uncachedInputTokens } from "../../src/bench/usage.js";
import { parseRecordedFixture } from "../../src/bench/provider.js";
import { ReplyOrderer } from "../../src/bench/variant-runner.js";
import { summarizeVale } from "../../src/bench/vale.js";
import { selectSample } from "../../src/bench/sample.js";
import { buildRunnerArgs, encodeExternCall, parseExternResult } from "../../src/bench/variant-runner.js";

const TEXT = "This is an invented sentence for a test.";

describe("hash", () => {
	it("canonicalJson sorts keys at every depth and drops whitespace", () => {
		assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } }), '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}');
		assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
	});

	it("the recipe id ignores key order and changes with every recipe field", () => {
		const base = {
			kind: "write" as const,
			variant_id: "v1",
			prompt_sha256: "p",
			model_id: "m",
			input_text_sha256: "t",
			input_render_sha256: "r",
			draw: 0,
			bench_commit: "c",
		};
		const id = recipeId(base);
		assert.equal(id, recipeId({ ...base }));
		assert.notEqual(id, recipeId({ ...base, draw: 1 }));
		assert.notEqual(id, recipeId({ ...base, input_text_sha256: "t2" }));
		assert.match(id, /^[0-9a-f]{64}$/);
	});

	it("rejects values JSON cannot encode instead of returning undefined or colliding", () => {
		assert.throws(() => canonicalJson(undefined), /unsupported value/);
		assert.throws(() => canonicalJson(() => 1), /unsupported value/);
		assert.throws(() => canonicalJson(Number.NaN), /unsupported number/);
		assert.throws(() => canonicalJson([1, undefined]), /unsupported value/);
		assert.throws(() => canonicalJson(new Array(1)), /unsupported value/);
		const holey = [1, 2];
		delete holey[0];
		assert.throws(() => canonicalJson(holey), /unsupported value/);
		assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
	});

	it("hashes text and bytes with sha256", () => {
		assert.equal(textSha256(TEXT), sha256Hex(Buffer.from(TEXT, "utf8")));
		assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	});
});

describe("prompt rendering", () => {
	const system = "You rewrite a text for a busy reader.";
	const stat = "Keep every fact and reply with the text only.";
	const a = renderWriterPrompt({ system, staticInstructions: stat, text: "First invented text." });
	const b = renderWriterPrompt({ system, staticInstructions: stat, text: "A second, longer invented text." });

	it("keeps the prefix byte for byte across texts and puts the text last", () => {
		assert.equal(a.system, b.system);
		assert.ok(a.user.startsWith(b.user.slice(0, b.user.length - "A second, longer invented text.".length)));
		assert.ok(a.user.endsWith("First invented text."));
		assert.ok(b.user.endsWith("A second, longer invented text."));
		assert.equal(a.staticPrefixBytes, b.staticPrefixBytes);
		assert.ok(a.staticPrefixBytes < a.totalBytes);
		assert.ok(b.totalBytes > a.totalBytes);
	});

	it("gives the same render hash for the same request and a new one for a new text", () => {
		assert.equal(a.renderSha256, renderWriterPrompt({ system, staticInstructions: stat, text: "First invented text." }).renderSha256);
		assert.notEqual(a.renderSha256, b.renderSha256);
	});

	it("builds the judge user message with A and B separated by a rule of five dashes", () => {
		assert.equal(renderJudgeUser("alpha", "beta"), "Version A:\n\nalpha\n\n-----\n\nVersion B:\n\nbeta");
		assert.ok(JUDGE_PROMPT_JS2.includes('"better"'));
	});
});

describe("judge verdicts", () => {
	it("parses the better field from a JSON reply, with or without code fences", () => {
		assert.equal(parseJudgeVerdict('{"better":"A","reason":"x"}'), "A");
		assert.equal(parseJudgeVerdict('```json\n{"only_in_A": [], "better": "B"}\n```'), "B");
		assert.equal(parseJudgeVerdict("no json here"), null);
		assert.equal(parseJudgeVerdict('{"better":"C"}'), null);
	});

	it("maps the winner by the presentation order", () => {
		assert.equal(winnerFromVerdict("B", 0), "rewrite");
		assert.equal(winnerFromVerdict("A", 0), "original");
		assert.equal(winnerFromVerdict("A", 1), "rewrite");
		assert.equal(winnerFromVerdict("B", 1), "original");
		assert.equal(winnerFromVerdict(null, 0), null);
	});

	it("derives a stable pair id and a seeded coin", () => {
		const p = pairId({ originalSha: "o", rewriteSha: "r", judgePromptSha: "j", panelVersion: "panel-1" });
		assert.equal(p, pairId({ originalSha: "o", rewriteSha: "r", judgePromptSha: "j", panelVersion: "panel-1" }));
		assert.notEqual(p, pairId({ originalSha: "o", rewriteSha: "r2", judgePromptSha: "j", panelVersion: "panel-1" }));
		const coin = orderForVote("seed", p, "judge-a", 0);
		assert.ok(coin === 0 || coin === 1);
		assert.equal(coin, orderForVote("seed", p, "judge-a", 0));
		const orders = new Set([0, 1, 2, 3, 4, 5, 6, 7].map((i) => orderForVote("seed", p, `judge-${i}`, 0)));
		assert.equal(orders.size, 2, "the coin must be able to give both orders");
	});
});

describe("preference rubric", () => {
	it("has one hard item and six soft items, with the rubric prompt naming them", () => {
		assert.equal(PREFERENCE_ITEMS.find((i) => i.hard)?.id, "facts");
		assert.equal(PREFERENCE_ITEMS.length, 7);
		assert.ok(PREFERENCE_PROMPT.includes(PREFERENCE_ITEMS[0]!.description));
		assert.ok(renderPreferenceUser("orig text", "new text").includes("orig text"));
	});

	it("scores a reply by the hard item and the soft items", () => {
		const reply =
			'```json\n{"items":{"facts":{"verdict":"pass","evidence":"all kept"},"degree":{"verdict":"pass","evidence":"ok"},' +
			'"reasons":{"verdict":"pass","evidence":"ok"},"preamble":{"verdict":"pass","evidence":"none"},' +
			'"formatting":{"verdict":"na","evidence":"no code"},"order":{"verdict":"pass","evidence":"same"},' +
			'"paragraphs":{"verdict":"fail","evidence":"merged"}}}\n```';
		const r = parsePreferenceReply(reply);
		assert.equal(r.items.facts.verdict, "pass");
		assert.equal(r.hardFail, false);
		assert.equal(r.pass, true);
		assert.ok(Math.abs(r.softScore - 4 / 5) < 1e-9);
		const na = parsePreferenceReply('{"items":{"facts":{"verdict":"na","evidence":"unclear"}}}');
		assert.equal(na.hardFail, true);
		assert.equal(na.pass, false);
		const bad = parsePreferenceReply('{"items":{"facts":{"verdict":"fail","evidence":"dropped a number"}}}');
		assert.equal(bad.hardFail, true);
		assert.equal(bad.pass, false);
		assert.equal(parsePreferenceReply("garbage").pass, false);
	});
});

describe("usage normalization", () => {
	it("reads Anthropic usage with total input inclusive of cache tokens", () => {
		const u = normalizeUsage("anthropic", { usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 400 } });
		assert.deepEqual(u, { inputTokens: 1400, cacheReadTokens: 900, cacheWriteTokens: 400, outputTokens: 20, reasoningTokens: 0, costUsdReported: null });
		assert.equal(uncachedInputTokens(u), 100);
		assert.ok(Math.abs(hitRate(u) - 900 / 1400) < 1e-9);
	});

	it("reads Bedrock Converse usage", () => {
		const u = normalizeUsage("bedrock", { usage: { inputTokens: 150, outputTokens: 30, cacheReadInputTokens: 700, cacheWriteInputTokens: 50 } });
		assert.equal(u.inputTokens, 900);
		assert.equal(u.cacheReadTokens, 700);
		assert.equal(u.cacheWriteTokens, 50);
		assert.equal(u.outputTokens, 30);
	});

	it("reads OpenAI-compatible usage with cached and reasoning details", () => {
		const u = normalizeUsage("openrouter", {
			usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600 }, completion_tokens_details: { reasoning_tokens: 10 }, cost: 0.0012 },
		});
		assert.deepEqual(u, { inputTokens: 1000, cacheReadTokens: 600, cacheWriteTokens: 0, outputTokens: 50, reasoningTokens: 10, costUsdReported: 0.0012 });
		assert.equal(uncachedInputTokens(u), 400);
		assert.ok(Math.abs(hitRate(u) - 0.6) < 1e-9);
	});

	it("reads Anthropic-shaped usage under another provider name", () => {
		const u = normalizeUsage("anthropic-vertex", { usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 } });
		assert.deepEqual(u, { inputTokens: 150, cacheReadTokens: 50, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, costUsdReported: null });
	});

	it("returns zeros for missing usage", () => {
		assert.deepEqual(normalizeUsage("openrouter", null), { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsdReported: null });
		assert.equal(hitRate(normalizeUsage("openrouter", null)), 0);
	});
});

describe("recorded fixture parsing", () => {
	it("returns an empty answer for bodies with null elements", async () => {
		const { extractTextFromBody } = await import("../../src/bench/provider.js");
		assert.equal(extractTextFromBody('{"choices":[null]}'), "");
		assert.equal(extractTextFromBody('{"content":[null, {"type":"text","text":"ok"}]}'), "ok");
	});

	it("accepts an array or an object with responses and names the file on a bad shape", () => {
		assert.equal(parseRecordedFixture('[{"text":"a"}]', "f.json").length, 1);
		assert.equal(parseRecordedFixture('{"responses":[{"text":"a"}]}', "f.json").length, 1);
		assert.throws(() => parseRecordedFixture("null", "f.json"), /f\.json must hold an array of responses/);
		assert.throws(() => parseRecordedFixture('"text"', "f.json"), /must hold an array of responses/);
		assert.throws(() => parseRecordedFixture("[null]", "f.json"), /entry 0 must be an object/);
		assert.throws(() => parseRecordedFixture('[{"text":"a"},null]', "f.json"), /entry 1 must be an object/);
	});
});

describe("ReplyOrderer", () => {
	it("releases lines only once every earlier request has its reply", () => {
		const o = new ReplyOrderer();
		assert.deepEqual(o.push(2, "two\n"), []);
		assert.deepEqual(o.push(1, "one\n"), ["one\n", "two\n"]);
		assert.deepEqual(o.push(4, "four\n"), []);
		assert.deepEqual(o.push(3, "three\n"), ["three\n", "four\n"]);
	});
});

describe("Vale summary", () => {
	it("passes only with no error and no warning alert", () => {
		const clean = summarizeVale({});
		assert.equal(clean.passed, true);
		assert.equal(clean.errors + clean.warnings, 0);
		const flagged = summarizeVale({
			"stdin.md": [
				{ Check: "ai-tells.SemicolonUsage", Severity: "error", Message: "x" },
				{ Check: "ai-tells.PassiveVoice", Severity: "warning", Message: "y" },
				{ Check: "ai-tells.PassiveVoice", Severity: "warning", Message: "z" },
			],
		});
		assert.equal(flagged.passed, false);
		assert.equal(flagged.errors, 1);
		assert.equal(flagged.warnings, 2);
		assert.equal(flagged.byRule["ai-tells.PassiveVoice"], 2);
		const hint = summarizeVale({ "stdin.md": [{ Check: "local.Length", Severity: "suggestion" }] });
		assert.equal(hint.passed, true);
		assert.equal(hint.suggestions, 1);
	});
});

describe("sample selection", () => {
	const row = (n: number, kind: string, audience = "person", chars = 300, code = 0) => ({
		text_id: `t${n}`,
		text_hash: sha256Hex(`invented-text-${n}`),
		audience,
		kind,
		format: "markdown",
		raw_chars: chars,
		code_blocks: code,
	});
	const rows = [
		...Array.from({ length: 12 }, (_, i) => row(i, "card", "person", i % 3 === 0 ? 120 : i % 3 === 1 ? 400 : 1500)),
		...Array.from({ length: 12 }, (_, i) => row(100 + i, "document")),
		...Array.from({ length: 12 }, (_, i) => row(200 + i, "pr_body")),
		...Array.from({ length: 6 }, (_, i) => row(300 + i, "commit_message")),
		...Array.from({ length: 6 }, (_, i) => row(400 + i, "slack_message")),
		row(900, "document", "agent"),
		row(901, "document", "person", 40),
		row(902, "document", "person", 300, 2),
	];
	const status = (r: ReturnType<typeof row>) => (Number(r.text_id.slice(1)) % 2 === 0 ? "pass" : "fail") as "pass" | "fail";

	it("picks eight passing and eight failing eligible texts, deterministic for a seed", async () => {
		const s = await selectSample(rows, { seed: "sample-v1", status });
		assert.equal(s.chosen.length, 16);
		assert.equal(s.chosen.filter((c) => c.half === "pass").length, 8);
		assert.equal(s.chosen.filter((c) => c.half === "fail").length, 8);
		for (const c of s.chosen) {
			assert.notEqual(c.row.audience, "agent");
			assert.equal(c.row.code_blocks, 0);
			assert.ok(c.row.raw_chars >= 60);
		}
		assert.deepEqual(
			s.chosen.map((c) => c.row.text_id),
			(await selectSample(rows, { seed: "sample-v1", status })).chosen.map((c) => c.row.text_id),
		);
		assert.notDeepEqual(
			s.chosen.map((c) => c.row.text_id),
			(await selectSample(rows, { seed: "other-seed", status })).chosen.map((c) => c.row.text_id),
		);
	});

	it("gives each half two of card, document, pr_body and a small kind when supply allows", async () => {
		const { chosen } = await selectSample(rows, { seed: "sample-v1", status });
		for (const half of ["pass", "fail"]) {
			const kinds = chosen.filter((c) => c.half === half).map((c) => c.row.kind);
			assert.equal(kinds.filter((k) => k === "card").length, 2);
			assert.equal(kinds.filter((k) => k === "document").length, 2);
			assert.equal(kinds.filter((k) => k === "pr_body").length, 2);
			assert.equal(kinds.filter((k) => k === "commit_message" || k === "slack_message").length, 2);
		}
	});

	it("fills a shortfall from the remaining eligible texts of the same half", async () => {
		// Only two pr_body rows survive, one passing and one failing, so each half misses one of its two pr_body quota slots and must fill it from the pool.
		const scarce = rows.filter((r) => r.kind !== "pr_body" || Number(r.text_id.slice(1)) < 202);
		const s = await selectSample(scarce, { seed: "s", status });
		assert.equal(s.chosen.length, 16);
		assert.equal(s.chosen.filter((c) => c.row.kind === "pr_body").length, 2, "both surviving pr_body rows are used");
		for (const half of ["pass", "fail"] as const) {
			const kinds = s.chosen.filter((c) => c.half === half).map((c) => c.row.kind);
			assert.equal(kinds.length, 8);
			assert.equal(kinds.filter((k) => k === "pr_body").length, 1);
			const buckets = [kinds.filter((k) => k === "card").length, kinds.filter((k) => k === "document").length, kinds.filter((k) => k === "commit_message" || k === "slack_message").length];
			assert.ok(buckets.some((n) => n > 2), "the shortfall must come from a kind already at quota");
		}
	});
});

describe("variant host line protocol", () => {
	it("encodes one call as one line and parses one result line", () => {
		assert.equal(encodeExternCall({ extern: "model.call", arg: { model: "m", system: "s", user: "u" } }), '{"extern":"model.call","arg":{"model":"m","system":"s","user":"u"}}\n');
		assert.deepEqual(parseExternResult('{"result":{"text":"ok"}}\n'), { text: "ok" });
		assert.throws(() => parseExternResult("not json"));
		assert.throws(() => parseExternResult('{"other":1}'));
	});

	it("builds the bound run command line in the tool's `-bind PROGRAM ARG... --` form", () => {
		const args = buildRunnerArgs({ bin: "variant-tool", bindFlag: "-bind", hostCommand: ["node", "host.js"], moduleOp: "Variant.run", argPath: "/tmp/arg.json", files: ["v.program"] });
		assert.deepEqual(args, ["run", "-bind", "node", "host.js", "--", "Variant.run", "/tmp/arg.json", "v.program"]);
	});
});
