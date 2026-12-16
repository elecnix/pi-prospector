import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { tempDb, type TempDb } from "./helpers.js";
import { openAsyncDatabase, type AsyncDatabase } from "../../src/db/async-db.js";
import { migrate } from "../../src/db/schema.js";
import { runSync } from "../../src/sync/index.js";
import { FIND_TWIN_SQL, SESSIONS_WITH_TWIN_KEYS_SQL, twinKeysOf } from "../../src/db/twin-queries.js";
import type { SessionSourceAdapter, ParsedSession } from "../../src/sync/adapter.js";
import type { MessageInsert } from "../../src/db/queries.js";

/**
 * Twins: one conversation that two sources recorded, such as a local transcript
 * and a gateway's log of the same requests. A secondary source's session that
 * shares a distinctive id with a primary session is stored once, as a link to
 * that session, whichever of the two the index saw first.
 */

interface Spec {
	id: string;
	/** Tool-call ids, one assistant message each. */
	calls: string[];
	mtime?: number;
	wire?: number;
}

const CALL = (n: number) => `call_${String(n).padStart(4, "0")}_abcdefghijklmnop`;

function messages(spec: Spec, source: string): MessageInsert[] {
	return spec.calls.flatMap((call, i) => [
		{
			id: `${spec.id}:u${i}`, session_id: spec.id, source, parent_id: null, timestamp: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
			role: "user", content_text: `please run step ${i} of the quarterly ledger`, content_thinking: null, tool_calls: null, tool_results: null,
			usage: null, model: null, cost_usd: null, provider_message_id: null, stop_reason: null, error_message: null,
		},
		{
			id: `${spec.id}:a${i}`, session_id: spec.id, source, parent_id: null, timestamp: `2026-01-01T00:00:${String(i).padStart(2, "0")}.500Z`,
			role: "assistant", content_text: `running step ${i} of the ledger`, content_thinking: null,
			tool_calls: JSON.stringify([{ id: call, name: "bash", arguments: {} }]), tool_results: null,
			usage: null, model: "m", cost_usd: null, provider_message_id: null, stop_reason: null, error_message: null,
		},
	]);
}

function parsed(spec: Spec, source: string, filePath: string, msgs: MessageInsert[], lastBatch = true): ParsedSession {
	return {
		session: {
			id: spec.id, file_path: filePath, project: "p", source, cwd: "", parent_session: null,
			started_at: "2026-01-01T00:00:00.000Z", last_line: spec.calls.length, last_modified: spec.mtime ?? 1000, analyzed_at: null,
			message_count: 0, branch_count: 0, name: null, tool_inventory: null,
		},
		messages: msgs,
		wire: Array.from({ length: spec.wire ?? 0 }, (_, i) => ({
			id: `${spec.id}/w${i}`, session_id: spec.id, source, kind: "request", chain: `${spec.id}/requests`,
			timestamp: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`, bytes: Buffer.from(JSON.stringify({ turn: i, pad: "x".repeat(2000) })),
		})),
		processedCount: msgs.length,
		processedTimestamp: spec.mtime ?? 1000,
		forksResolved: 0,
		lastBatch,
	};
}

/** A source of inline sessions. `batches` splits each session's messages into that many batched reads. */
function source(tag: string, specs: Spec[], opts: { secondary?: boolean; batches?: number } = {}): SessionSourceAdapter {
	const file = (s: Spec) => `${tag}://${s.id}`;
	const adapter: SessionSourceAdapter = {
		source: tag,
		secondary: opts.secondary,
		async discover() {
			return specs.map((s) => ({ filePath: file(s), project: "p", mtime: s.mtime ?? 1000, size: s.calls.length, source: tag }));
		},
		async read(disc): Promise<ParsedSession> {
			const spec = specs.find((s) => file(s) === disc.filePath)!;
			return parsed(spec, tag, disc.filePath, messages(spec, tag));
		},
	};
	if (opts.batches) {
		const n = opts.batches;
		adapter.readBatches = async function* (disc) {
			const spec = specs.find((s) => file(s) === disc.filePath)!;
			const all = messages(spec, tag);
			const size = Math.ceil(all.length / n);
			for (let b = 0; b < n; b++) yield parsed({ ...spec, wire: b === n - 1 ? spec.wire : 0 }, tag, disc.filePath, all.slice(b * size, (b + 1) * size), b === n - 1);
		};
	}
	return adapter;
}

/** A sync that must report no error: a failed file would otherwise only show as a missing row. */
async function sync(db: AsyncDatabase, adapters: SessionSourceAdapter[], opts?: Parameters<typeof runSync>[2]): ReturnType<typeof runSync> {
	const result = await runSync(db, adapters, opts);
	assert.deepEqual(result.errors, []);
	return result;
}

async function count(db: AsyncDatabase, sql: string, ...params: unknown[]): Promise<number> {
	return ((await db.prepare(sql).get(...params)) as { n: number }).n;
}

async function twinRow(db: AsyncDatabase, id: string): Promise<{ twin_session_id: string; twin_index: string; state: string } | undefined> {
	return (await db.prepare("SELECT twin_session_id, twin_index, state FROM session_twins WHERE session_id = ?").get(id)) as
		| { twin_session_id: string; twin_index: string; state: string }
		| undefined;
}

/** The term index as a sorted list, to compare two databases. */
async function terms(db: AsyncDatabase): Promise<string> {
	const rows = await db.prepare("SELECT term, sessions FROM term_sessions WHERE sessions > 0 ORDER BY term").all();
	return JSON.stringify(rows);
}

const local = (specs: Spec[]) => source("local", specs);
const gateway = (specs: Spec[], batches?: number) => source("gateway", specs, { secondary: true, batches });

const L1: Spec = { id: "L1", calls: [CALL(1), CALL(2), CALL(3)] };
const G1: Spec = { id: "G1", calls: [CALL(2), CALL(3), CALL(4)], wire: 3 };

let t: TempDb;
let dir: string;
const extra: TempDb[] = [];

beforeEach(async () => {
	t = await tempDb();
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "prospector-twins-"));
});

afterEach(async () => {
	await t.close();
	for (const x of extra.splice(0)) await x.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

describe("twinKeysOf", () => {
	it("takes distinctive tool-call ids and provider message ids from assistant messages only", () => {
		const [user, assistant] = messages({ id: "S", calls: [CALL(7)] }, "local");
		const keys = twinKeysOf([user!, { ...assistant!, provider_message_id: "resp_0123456789abcdef" }]);
		assert.deepEqual(keys.sort(), [`call:${CALL(7)}`, "resp:resp_0123456789abcdef"]);
	});

	it("ignores short ids, which a provider may hand out to every session", () => {
		const [, assistant] = messages({ id: "S", calls: ["call_1"] }, "local");
		assert.deepEqual(twinKeysOf([{ ...assistant!, provider_message_id: "chatcmpl-12" }]), []);
	});

	it("ignores tool calls it cannot parse", () => {
		const [, assistant] = messages({ id: "S", calls: [CALL(1)] }, "local");
		assert.deepEqual(twinKeysOf([{ ...assistant!, tool_calls: "not json" }]), []);
	});
});

describe("runSync with a secondary source", () => {
	it("links a secondary session to the primary session that already holds its call ids, and keeps its wire records", async () => {
		const result = await sync(t.db, [local([L1]), gateway([G1])]);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM sessions"), 1);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G1'"), 0);
		assert.deepEqual({ ...(await twinRow(t.db, "G1")) }, { twin_session_id: "L1", twin_index: "", state: "linked" });
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM wire_records WHERE session_id = 'G1'"), 3);
		assert.equal(result.bySource["gateway"]?.twinsLinked, 1);
		assert.equal(result.bySource["gateway"]?.sessionsAdded, 0);
		assert.equal(result.bySource["gateway"]?.wireAdded, 3);
	});

	it("reads an unchanged twin once, from the link's own cursor", async () => {
		await sync(t.db, [local([L1]), gateway([G1])]);
		const again = await sync(t.db, [local([L1]), gateway([G1])]);
		assert.equal(again.sessionsSkipped, 2);
		assert.equal(again.bySource["gateway"], undefined);
		const grown = await sync(t.db, [local([L1]), gateway([{ ...G1, mtime: 2000, wire: 4 }])]);
		assert.equal(grown.bySource["gateway"]?.wireAdded, 1);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G1'"), 0);
	});

	it("drops a secondary copy stored before its twin arrived, and the term index forgets it", async () => {
		const first = await sync(t.db, [gateway([G1])]);
		assert.equal(first.bySource["gateway"]?.sessionsAdded, 1);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G1'"), 6);

		const second = await sync(t.db, [local([L1]), gateway([G1])]);
		assert.equal(second.bySource["gateway"]?.twinCopiesDropped, 1);
		assert.deepEqual(
			await t.db.prepare("SELECT id FROM sessions ORDER BY id").all(),
			[{ id: "L1" }],
		);
		for (const table of ["messages", "session_terms", "twin_keys"]) {
			assert.equal(await count(t.db, `SELECT count(*) AS n FROM ${table} WHERE session_id = 'G1'`), 0, table);
		}
		assert.equal((await twinRow(t.db, "G1"))?.state, "linked");
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM wire_records WHERE session_id = 'G1'"), 3);

		const only = await tempDb();
		extra.push(only);
		await sync(only.db, [local([L1])]);
		assert.equal(await terms(t.db), await terms(only.db));

		const third = await sync(t.db, [local([L1]), gateway([G1])]);
		assert.equal(third.sessionsSkipped, 2);
	});

	it("drops the batches already stored when a later batch of the same read shows the twin", async () => {
		const late: Spec = { id: "G2", calls: [CALL(40), CALL(41), CALL(3)], wire: 2 };
		const result = await sync(t.db, [local([L1]), gateway([late], 3)]);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G2'"), 0);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM sessions WHERE id = 'G2'"), 0);
		assert.equal((await twinRow(t.db, "G2"))?.state, "linked");
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM wire_records WHERE session_id = 'G2'"), 2);
		assert.equal(result.bySource["gateway"]?.twinsLinked, 1);
	});

	it("stores a secondary session in full when no distinctive id ties it to a primary one", async () => {
		const shortIds: Spec = { id: "L3", calls: ["call_1", "call_2"] };
		const gw: Spec = { id: "G3", calls: ["call_1", "call_2"] };
		await sync(t.db, [local([L1, shortIds]), gateway([gw])]);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G3'"), 4);
		assert.equal(await twinRow(t.db, "G3"), undefined);
	});

	it("drops a stored copy on a run that reads only the primary source", async () => {
		await sync(t.db, [gateway([G1])]);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G1'"), 6);
		await sync(t.db, [local([L1]), gateway([G1])], { source: "local" });
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G1'"), 0);
		assert.equal((await twinRow(t.db, "G1"))?.twin_session_id, "L1");
	});

	it("never links two sessions of a primary source", async () => {
		const fork: Spec = { id: "L2", calls: [CALL(1), CALL(9)] };
		await sync(t.db, [local([L1, fork])]);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM sessions"), 2);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM session_twins"), 0);
	});

	it("keeps a copy that analysis output references, and drops it once that output is gone", async () => {
		await sync(t.db, [gateway([G1])]);
		await t.db
			.prepare(
				`INSERT INTO analysis_nodes (id, session_id, analyzer_id, analyzer_version_id, config_id, node_kind, content_json, source_set_hash, input_key, created_at)
				 VALUES ('n1', 'G1', 'a', 'v', 'c', 'finding', '{}', 'h', 'k', '2026-01-01T00:00:00.000Z')`,
			)
			.run();
		const kept = await sync(t.db, [local([L1]), gateway([G1])]);
		assert.equal(kept.bySource["gateway"]?.twinCopiesKept, 1);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G1'"), 6);
		assert.equal((await twinRow(t.db, "G1"))?.state, "kept");

		await t.db.prepare("DELETE FROM analysis_nodes WHERE id = 'n1'").run();
		const dropped = await sync(t.db, [local([L1]), gateway([G1])]);
		assert.equal(dropped.bySource["gateway"]?.twinCopiesDropped, 1);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM sessions WHERE id = 'G1'"), 0);
		assert.equal((await twinRow(t.db, "G1"))?.state, "linked");
	});
});

describe("runSync with a twin index", () => {
	async function primaryIndex(specs: Spec[]): Promise<string> {
		const file = path.join(dir, "primary.db");
		const db = openAsyncDatabase(file);
		await migrate(db);
		await sync(db, [local(specs)]);
		await db.close();
		return file;
	}

	it("links a secondary session to its twin in another index, which it only reads", async () => {
		const index = await primaryIndex([L1]);
		const before = fs.readFileSync(index);
		const result = await sync(t.db, [gateway([G1])], { twinIndexes: [index] });
		assert.deepEqual(result.errors, []);
		assert.deepEqual({ ...(await twinRow(t.db, "G1")) }, { twin_session_id: "L1", twin_index: index, state: "linked" });
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM sessions"), 0);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM wire_records"), 3);
		assert.ok(fs.readFileSync(index).equals(before), "the twin index is not written");
	});

	it("drops a copy once its twin reaches the other index", async () => {
		const index = path.join(dir, "primary.db");
		const other = openAsyncDatabase(index);
		await migrate(other);
		await sync(t.db, [gateway([G1])], { twinIndexes: [index] });
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G1'"), 6);

		await sync(other, [local([L1])]);
		await other.close();
		const result = await sync(t.db, [gateway([G1])], { twinIndexes: [index] });
		assert.equal(result.bySource["gateway"]?.twinCopiesDropped, 1);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM sessions"), 0);
		assert.deepEqual({ ...(await twinRow(t.db, "G1")) }, { twin_session_id: "L1", twin_index: index, state: "linked" });

		const again = await sync(t.db, [gateway([G1])], { twinIndexes: [index] });
		assert.equal(again.sessionsSkipped, 1);
	});

	it("drops a copy stored while its twin index could not be read, once the index is back", async () => {
		const index = await primaryIndex([L1]);
		// A run that reads the index sweeps every message it holds.
		await sync(t.db, [gateway([])], { twinIndexes: [index] });
		const away = `${index}.away`;
		fs.renameSync(index, away);
		const missing = await runSync(t.db, [gateway([G1])], { twinIndexes: [index] });
		assert.match(missing.errors[0] ?? "", /does not exist/);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G1'"), 6);

		fs.renameSync(away, index);
		await sync(t.db, [gateway([G1])], { twinIndexes: [index] });
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G1'"), 0);
		assert.deepEqual({ ...(await twinRow(t.db, "G1")) }, { twin_session_id: "L1", twin_index: index, state: "linked" });
	});

	it("reports a twin index it cannot use and stores the session in full", async () => {
		const index = await primaryIndex([L1]);
		const db = openAsyncDatabase(index);
		await db.exec("DROP TABLE twin_keys");
		await db.close();
		const result = await runSync(t.db, [gateway([G1])], { twinIndexes: [index, path.join(dir, "missing.db")] });
		assert.equal(result.errors.length, 2);
		assert.match(result.errors[0]!, /twin index .*primary\.db.*no twin keys/);
		assert.match(result.errors[1]!, /twin index .*missing\.db/);
		assert.equal(await count(t.db, "SELECT count(*) AS n FROM messages WHERE session_id = 'G1'"), 6);
	});
});

describe("the twin key index", () => {
	it("is searched by key, never scanned, so a lookup stays cheap on a large index", async () => {
		for (const sql of [FIND_TWIN_SQL, SESSIONS_WITH_TWIN_KEYS_SQL]) {
			const plan = ((await t.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("[]", "[]")) as Array<{ detail: string }>).map((r) => r.detail);
			assert.ok(plan.some((d) => d.startsWith("SEARCH k USING PRIMARY KEY")), plan.join(" | "));
			assert.ok(!plan.some((d) => /^SCAN (k|s)\b/.test(d)), plan.join(" | "));
		}
	});

	it("is built from the messages stored before it existed", async () => {
		await sync(t.db, [local([L1])]);
		const keys = await t.db.prepare("SELECT key, session_id FROM twin_keys ORDER BY key").all();
		assert.equal(keys.length, 3);
		await t.db.exec("DROP TABLE twin_keys");
		await migrate(t.db);
		assert.deepEqual(await t.db.prepare("SELECT key, session_id FROM twin_keys ORDER BY key").all(), keys);
	});
});
