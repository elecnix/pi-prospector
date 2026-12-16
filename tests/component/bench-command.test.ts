import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { benchMain, parseBenchArgs } from "../../src/commands/bench.js";
import type { ModelProvider, ProviderCallRequest, ProviderResponse } from "../../src/bench/provider.js";
import type { VariantContext, VariantResult, VariantRunner } from "../../src/bench/variant-runner.js";
import type { ValeChecker, ValeSummary } from "../../src/bench/vale.js";
import { textSha256 } from "../../src/bench/hash.js";

let tmp: string;
let savedDb: string | undefined;
beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bench-cmd-"));
	savedDb = process.env["PROSPECTOR_DB_PATH"];
	process.env["PROSPECTOR_DB_PATH"] = path.join(tmp, "bench.db");
});
afterEach(() => {
	if (savedDb === undefined) delete process.env["PROSPECTOR_DB_PATH"];
	else process.env["PROSPECTOR_DB_PATH"] = savedDb;
	fs.rmSync(tmp, { recursive: true, force: true });
});

class EchoProvider implements ModelProvider {
	readonly name = "echo";
	calls = 0;
	async complete(req: ProviderCallRequest): Promise<ProviderResponse> {
		this.calls++;
		let text: string;
		if (req.settings.model.startsWith("judge") || req.settings.model.startsWith("pref")) {
			text = req.settings.model.startsWith("pref") ? JSON.stringify({ items: { facts: { verdict: "pass", evidence: "ok" } } }) : JSON.stringify({ better: "B" });
		} else {
			text = req.user.slice(req.user.lastIndexOf("\n\n") + 2).replaceAll("very ", "");
		}
		const requestBody = JSON.stringify({ model: req.settings.model, system: req.system, user: req.user, max_tokens: req.settings.maxTokens });
		return { status: "ok", httpStatus: 200, error: null, finishReason: "stop", text, rawBody: JSON.stringify({ text }), requestBody, usage: { prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 30 } } };
	}
	extractText(rawBody: string): string {
		return (JSON.parse(rawBody) as { text: string }).text;
	}
}

const runner: VariantRunner = {
	async run(ctx: VariantContext): Promise<VariantResult> {
		if (ctx.variant.name === "v0-copy") return { rewrite: ctx.text, rewrites: [ctx.text], trace: null };
		const r = await ctx.callModel({ modelId: ctx.variant.writerModel ?? "writer-cheap", system: ctx.variant.systemPrompt, staticInstructions: ctx.variant.staticInstructions, text: ctx.text, draw: 0 });
		return { rewrite: r.text, rewrites: [r.text], trace: null };
	},
};
const vale: ValeChecker = { check: async (text: string): Promise<ValeSummary> => ({ passed: !text.includes("very"), errors: 0, warnings: text.includes("very") ? 1 : 0, suggestions: 0, totalAlerts: text.includes("very") ? 1 : 0, byRule: {} }) };

function writeFixture(dir: string): string {
	const corpus = path.join(dir, "corpus.jsonl");
	const kinds = ["card", "document", "pr_body", "commit_message"];
	const lines: string[] = [];
	for (let i = 0; i < 16; i++) {
		const text = i % 2 === 0 ? `Item ${i} has a very long sentence that a busy reader only skims once.` : `Item ${i} is plain and short enough for a busy reader who reads it once.`;
		lines.push(JSON.stringify({ text_id: `t${i}`, text_hash: textSha256(text), audience: "person", kind: kinds[i % 4]!, format: "markdown", raw_chars: text.length, code_blocks: 0, text }));
	}
	fs.writeFileSync(corpus, lines.join("\n") + "\n");
	const settings = path.join(dir, "settings.json");
	fs.writeFileSync(
		settings,
		JSON.stringify({
			runId: "cmd-run-test",
			label: "first matrix (test)",
			sampleId: "sample-test",
			seed: "seed-test",
			corpusPath: corpus,
			provider: "recorded:/dev/null",
			valeConfig: path.join(dir, "unused.vale.ini"),
			models: [
				{ id: "writer-cheap", settings: { provider: "openrouter", model: "cheap-writer", maxTokens: 1000 } },
				{ id: "judge-a", settings: { provider: "openrouter", model: "judge-a", maxTokens: 500 } },
				{ id: "pref-judge", settings: { provider: "openrouter", model: "pref-judge", maxTokens: 500 } },
			],
			panel: [{ name: "judge-a", modelId: "judge-a" }],
			preferenceJudge: { modelId: "pref-judge" },
			panelVersion: "panel-test-1",
			variantRunner: { bin: "variant-tool", bindFlag: "-bind", moduleOp: "Variant.run", variantDir: dir },
			variants: ["v0-copy", "v3-guidance"],
			minVotes: 2,
			bootstrap: 0,
			perHalf: 2,
		}),
	);
	return settings;
}

describe("prospect bench command", () => {
	it("parses matrix arguments and rejects unknown flags", () => {
		assert.deepEqual(parseBenchArgs("matrix --settings s.json --provider recorded:f.json --out o.json"), { action: "matrix", settings: "s.json", provider: "recorded:f.json", out: "o.json" });
		assert.throws(() => parseBenchArgs("matrix"), /needs --settings/);
		assert.throws(() => parseBenchArgs("matrix --settings s.json --nope x"), /unknown flag --nope/);
		assert.throws(() => parseBenchArgs("bogus"), /Usage: prospect bench matrix/);
	});

	it("runs the matrix from one command, writes the result file, and spends nothing on a second run", async () => {
		const settings = writeFixture(tmp);
		const provider = new EchoProvider();
		const out = path.join(tmp, "result.json");
		const logged: string[] = [];
		const original = console.log;
		console.log = (...parts: unknown[]) => logged.push(parts.map(String).join(" "));
		try {
			const first = await benchMain(`matrix --settings ${settings} --out ${out}`, { provider, runner, vale });
			assert.equal(first.texts, 4);
			assert.equal(first.results.length, 8);
			const calls = provider.calls;
			assert.ok(calls > 0);
			assert.ok(fs.existsSync(out));
			const written = JSON.parse(fs.readFileSync(out, "utf8")) as { results: unknown[]; summary: Array<{ variant: string }> };
			assert.equal(written.results.length, 8);
			assert.ok(written.summary.some((s) => s.variant === "v3-guidance"));

			const second = await benchMain(`matrix --settings ${settings}`, { provider, runner, vale });
			assert.equal(provider.calls, calls, "the second run must reuse every stored answer");
			assert.ok(second.dedupeHits > 0);
		} finally {
			console.log = original;
		}
		assert.ok(logged.some((l) => l.includes("bench run cmd-run-test")));
	});

	it("names the missing paid provider clearly when no recorded fixture is given", async () => {
		const settings = writeFixture(tmp);
		const raw = JSON.parse(fs.readFileSync(settings, "utf8")) as { provider: string };
		raw.provider = "bedrock";
		fs.writeFileSync(settings, JSON.stringify(raw));
		await assert.rejects(() => benchMain(`matrix --settings ${settings}`, { runner, vale }), /no provider named 'bedrock'/);
	});
});
