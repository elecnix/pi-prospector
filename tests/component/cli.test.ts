import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { FIXTURES } from "./helpers.js";
import { Check } from "typebox/value";
import { main } from "../../src/cli.js";
import { openAsyncDatabase } from "../../src/db/async-db.js";
import { METRICS_PENDING } from "../../src/analyze/metrics/registry.js";
import { fingerprintSchema } from "../../src/fingerprint/schema.js";
import { collectContributors } from "../../src/fingerprint/registry.js";
import { BUILTIN_ANALYZERS } from "../../src/analyze/defaults.js";
import type { ModelRegistry } from "../../src/pi-stubs.js";

/**
 * The standalone `prospect` command: the slash commands, run under plain Node
 * with no pi session. The model registry here fails every lookup, so a command
 * that reached for a model would fail the test.
 */

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "prospect.js");
const ENV = ["PROSPECTOR_CONFIG", "PROSPECTOR_DB_PATH", "PROSPECTOR_SESSIONS_DIR", "PROSPECTOR_CLAUDE_SESSIONS_DIR", "PROSPECTOR_ANALYZERS_DIR"];
let tmpDir: string;

const noModels: ModelRegistry = {
	find: () => {
		throw new Error("no model lookups in this test");
	},
	getAll: () => [],
	getAvailable: () => [],
	getApiKeyAndHeaders: async () => ({ ok: false, error: "no creds in test" }),
};

async function capture(argv: string[]): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const log = console.log;
	const error = console.error;
	console.log = (...parts: unknown[]) => void out.push(parts.join(" "));
	console.error = (...parts: unknown[]) => void err.push(parts.join(" "));
	try {
		const code = await main(argv, { modelRegistry: noModels });
		return { code, out: out.join("\n"), err: err.join("\n") };
	} finally {
		console.log = log;
		console.error = error;
	}
}

before(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prospector-cli-"));
	const configFile = path.join(tmpDir, "prospector.json");
	fs.writeFileSync(configFile, JSON.stringify({ defaultAnalyzers: ["turn-pair-core", "files-in-play"] }));
	process.env["PROSPECTOR_CONFIG"] = configFile;
	process.env["PROSPECTOR_DB_PATH"] = path.join(tmpDir, "cli.db");
	process.env["PROSPECTOR_SESSIONS_DIR"] = FIXTURES;
	process.env["PROSPECTOR_CLAUDE_SESSIONS_DIR"] = path.join(tmpDir, "no-claude-sessions");
	process.env["PROSPECTOR_ANALYZERS_DIR"] = path.join(tmpDir, "no-custom-analyzers");
});

after(() => {
	for (const k of ENV) delete process.env[k];
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("prospect CLI", () => {
	it("lists every command when run with no arguments", async () => {
		const { code, out } = await capture([]);
		assert.equal(code, 0);
		assert.match(out, /Usage: prospect <command> \[args\]/);
		for (const name of ["sync", "analyze", "stats", "leaks", "search", "keywords", "viz"]) {
			assert.match(out, new RegExp(`^  ${name} `, "m"), `usage lists ${name}`);
		}
	});

	it("prints a command's full description for help <command> and <command> --help", async () => {
		const viaHelp = await capture(["help", "analyze"]);
		const viaFlag = await capture(["analyze", "--help"]);
		assert.equal(viaHelp.code, 0);
		assert.match(viaHelp.out, /--backfill-missing/);
		assert.equal(viaFlag.out, viaHelp.out);
	});

	it("rejects an unknown command with exit code 2", async () => {
		const { code, err } = await capture(["nope"]);
		assert.equal(code, 2);
		assert.match(err, /Unknown command: nope/);
	});

	it("runs sync, analyze, and stats without a pi session", async () => {
		assert.equal((await capture(["sync"])).code, 0);
		const analyze = await capture(["analyze"]);
		assert.equal(analyze.code, 0);
		assert.match(analyze.out, /0 failed/);
		const stats = await capture(["stats"]);
		assert.equal(stats.code, 0);
		assert.match(stats.out, /Sessions/i);
	});

	it("prints one analyzer's metric definitions and lists the analyzers that have none", async () => {
		const one = await capture(["metrics", "--analyzer", "session-ending"]);
		assert.equal(one.code, 0);
		assert.match(one.out, /Session ending label/);
		assert.match(one.out, /version \d+\.\d+, deterministic/);
		const gaps = await capture(["metrics", "--gaps"]);
		assert.equal(gaps.code, 0);
		const first = METRICS_PENDING[0];
		if (first === undefined) assert.match(gaps.out, /Every analyzer has metric definitions/);
		else assert.ok(gaps.out.includes(first), "the gap list names a pending analyzer");
		assert.equal((await capture(["metrics", "--analyzer", "nope"])).code, 1);
		assert.equal((await capture(["metrics", "--analyzer"])).code, 1);
	});

	it("prints a fingerprint as JSON, writes one to a file, and fails on a bad flag", async () => {
		await capture(["sync"]);
		const printed = await capture(["fingerprint", "--as-of", "2030-01-01"]);
		assert.equal(printed.code, 0);
		const fingerprint = JSON.parse(printed.out);
		assert.equal(fingerprint.kind, "corpus-fingerprint");
		assert.equal(fingerprint.asOf, "2030-01-01");
		assert.ok(fingerprint.sessions.count > 0);
		assert.ok(Check(fingerprintSchema(collectContributors(BUILTIN_ANALYZERS)), fingerprint), "the printed JSON does not match the schema");

		const file = path.join(tmpDir, "fingerprint.json");
		const written = await capture(["fingerprint", "--out", file, "--source", "pi"]);
		assert.equal(written.code, 0);
		assert.equal(JSON.parse(fs.readFileSync(file, "utf-8")).filter.sources[0], "pi");

		const csv = await capture(["fingerprint", "--format", "csv"]);
		assert.equal(csv.code, 0);
		assert.match(csv.out, /^metric,value\nschemaVersion,2\n/);

		const bad = await capture(["fingerprint", "--source", "vim"]);
		assert.equal(bad.code, 1);
		assert.equal((await capture(["fingerprint", "--format", "xml"])).code, 1);
	});

	it("prints a synced session's keywords and fails for an unknown session or a missing id", async () => {
		await capture(["sync"]);
		const index = openAsyncDatabase(process.env["PROSPECTOR_DB_PATH"]!, { readonly: true });
		let id: string;
		try {
			const row = (await index.prepare("SELECT session_id FROM session_terms GROUP BY session_id ORDER BY COUNT(*) DESC LIMIT 1").get()) as { session_id: string } | undefined;
			assert.ok(row, "the synced fixtures hold at least one session with terms");
			id = row.session_id;
		} finally {
			await index.close();
		}
		const shown = await capture(["keywords", id, "--limit", "3"]);
		assert.equal(shown.code, 0, shown.err);
		assert.match(shown.out, new RegExp(`^Keywords of session ${id}: top 3 of \\d+ terms`));
		assert.equal(shown.out.split("\n").filter((l) => /^ +\d+\. /.test(l)).length, 3);

		const unknown = await capture(["keywords", "no-such-session"]);
		assert.equal(unknown.code, 1);
		assert.match(unknown.err, /^prospect keywords: no session 'no-such-session'/);
		const bare = await capture(["keywords"]);
		assert.equal(bare.code, 1);
		assert.match(bare.err, /Usage: prospect keywords/);
	});

	it("prints a command's error and warning notices to stderr, once each", async () => {
		const bad = await capture(["fingerprint", "--source", "bogus"]);
		assert.equal(bad.code, 1);
		assert.equal(bad.out, "");
		assert.match(bad.err, /^prospect fingerprint: unknown source 'bogus'/);

		// A command that also printed the notice to stdout does not print it twice.
		const warned = await capture(["analyzers", "bogus"]);
		const both = `${warned.out}\n${warned.err}`;
		assert.equal(both.split("Unknown analyzers subcommand").length - 1, 1, both);
	});

	it("passes the remaining arguments to the command", async () => {
		const { code, out } = await capture(["analyzers", "list"]);
		assert.equal(code, 0);
		assert.match(out, /session-ending .*off by default/);
	});

	it("asks the usage-report question before a command and sends the report after it (#290)", async () => {
		const calls: string[] = [];
		const log = console.log;
		console.log = () => undefined;
		try {
			await main(["stats"], {
				modelRegistry: noModels,
				askConsent: async () => void calls.push("ask"),
				sendReport: async () => void calls.push("send"),
			});
			await main(["telemetry", "status"], {
				modelRegistry: noModels,
				askConsent: async () => void calls.push("ask telemetry"),
				sendReport: async () => void calls.push("send telemetry"),
			});
		} finally {
			console.log = log;
		}
		assert.deepEqual(calls, ["ask", "send"]);
	});

	it("neither asks nor sends the usage report around a command that only reads the index", async () => {
		await capture(["sync"]);
		const calls: string[] = [];
		const log = console.log;
		console.log = () => undefined;
		try {
			const code = await main(["fingerprint"], {
				modelRegistry: noModels,
				askConsent: async () => void calls.push("ask"),
				sendReport: async () => void calls.push("send"),
			});
			assert.equal(code, 0);
		} finally {
			console.log = log;
		}
		assert.deepEqual(calls, []);
	});

	it("runs as an executable and exits when the command finishes", async () => {
		const { stdout } = await promisify(execFile)(process.execPath, [BIN, "stats"], { env: process.env, timeout: 60_000 });
		assert.match(stdout, /Sessions/i);
	});
});
