import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { benchMain, expandHome, parseBenchArgs } from "../../src/commands/bench.js";
import { textSha256 } from "../../src/bench/hash.js";
import { copyAndCallRunner as runner, fakeVale as vale, OfflineProvider as EchoProvider } from "./bench-fixtures.js";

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
	it("expands a leading tilde on every external path, including the variant tool path", () => {
		const home = process.env["HOME"] ?? "";
		assert.equal(expandHome("~/bin/variant-tool"), `${home}/bin/variant-tool`);
		assert.equal(expandHome("~"), home);
		assert.equal(expandHome("/opt/bin/variant-tool"), "/opt/bin/variant-tool");
		assert.equal(expandHome("~other/x"), "~other/x");
	});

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

	it("rejects a settings file that lacks required fields with a clear error", async () => {
		const settings = writeFixture(tmp);
		const raw = JSON.parse(fs.readFileSync(settings, "utf8")) as Record<string, unknown>;
		delete raw["provider"];
		fs.writeFileSync(settings, JSON.stringify(raw));
		await assert.rejects(() => benchMain(`matrix --settings ${settings}`, { runner, vale }), /does not match the expected schema/);
	});

	it("refuses a live provider without a budget ceiling, before any call", async () => {
		const settings = writeFixture(tmp);
		const raw = JSON.parse(fs.readFileSync(settings, "utf8")) as Record<string, unknown>;
		raw["provider"] = "ollama";
		fs.writeFileSync(settings, JSON.stringify(raw));
		await assert.rejects(() => benchMain(`matrix --settings ${settings}`, { runner, vale, env: {} }), /needs budgetUsd for a live provider/);
	});

	it("refuses a live run whose key variable is empty, naming the variable and not a value", async () => {
		const settings = writeFixture(tmp);
		const raw = JSON.parse(fs.readFileSync(settings, "utf8")) as Record<string, unknown>;
		raw["provider"] = "ollama";
		raw["budgetUsd"] = 5;
		raw["prices"] = ["writer-cheap", "judge-a", "pref-judge"].map((modelId) => ({ modelId, input: 1, cachedInput: 0.1, cacheWrite: 1.25, output: 2 }));
		(raw["models"] as Array<{ settings: Record<string, unknown> }>).forEach((m) => {
			m.settings["provider"] = "ollama";
		});
		fs.writeFileSync(settings, JSON.stringify(raw));
		await assert.rejects(() => benchMain(`matrix --settings ${settings}`, { runner, vale, env: {} }), /environment variable OLLAMA_ELECNIX_KEY/);
	});

	it("rejects a settings file that carries a key value", async () => {
		const settings = writeFixture(tmp);
		const raw = JSON.parse(fs.readFileSync(settings, "utf8")) as { models: Array<{ settings: Record<string, unknown> }> };
		raw.models[0]!.settings["apiKey"] = "invented-key-value";
		fs.writeFileSync(settings, JSON.stringify(raw));
		await assert.rejects(() => benchMain(`matrix --settings ${settings}`, { runner, vale }), /does not match the expected schema/);
	});

	it("stops a recorded run at the ceiling in the settings and records the run as stopped_at_budget", async () => {
		const settings = writeFixture(tmp);
		const raw = JSON.parse(fs.readFileSync(settings, "utf8")) as Record<string, unknown>;
		raw["budgetUsd"] = 0.0025;
		raw["prices"] = ["writer-cheap", "judge-a", "pref-judge"].map((modelId) => ({ modelId, input: 1, cachedInput: 0.1, cacheWrite: 1.25, output: 2 }));
		fs.writeFileSync(settings, JSON.stringify(raw));
		const provider = new EchoProvider();
		await assert.rejects(() => benchMain(`matrix --settings ${settings}`, { provider, runner, vale }), /stopped_at_budget/);
		assert.equal(provider.calls, 4, "the ceiling admits the four preference calls of the copy variant and stops before the first writer call");
		const { openAsyncDatabase } = await import("../../src/db/async-db.js");
		const { getDbPath } = await import("../../src/config.js");
		const db = openAsyncDatabase(getDbPath());
		try {
			const run = (await db.prepare("SELECT status FROM bench_run WHERE run_id = ?").get("cmd-run-test")) as { status: string };
			assert.equal(run.status, "stopped_at_budget");
			const events = (await db.prepare("SELECT COUNT(*) AS n FROM bench_event WHERE kind = 'stopped_at_budget' AND run_id = ?").get("cmd-run-test")) as { n: number };
			assert.equal(events.n, 1);
		} finally {
			await db.close();
		}
	});
});
