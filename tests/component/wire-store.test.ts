import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { tempDb, type TempDb } from "./helpers.js";
import { putWireRecord, readWireRecord, WIRE_MAX_DEPTH } from "../../src/sync/wire-store.js";
import { wireRecordIdsWithPrefix, wireStats } from "../../src/db/wire-queries.js";
import { runSync } from "../../src/sync/index.js";
import type { SessionSourceAdapter, ParsedSession } from "../../src/sync/adapter.js";
import type { WireRecordInsert } from "../../src/db/wire-queries.js";

/**
 * The wire store: recorded request and response bodies kept as a graph of
 * blocks. Fixtures are synthetic requests in the shape a coding agent sends a
 * model: a system prompt, tool definitions, and a message list that grows by a
 * turn on every request.
 */

let t: TempDb;

beforeEach(async () => {
	t = await tempDb();
});

afterEach(async () => {
	await t.close();
});

/** Deterministic filler text, different for every seed, so blocks do not repeat by accident. */
function text(seed: number, bytes: number): string {
	let out = "";
	let x = seed * 2654435761;
	while (out.length < bytes) {
		x = (x * 1103515245 + 12345) % 2147483648;
		out += `w${x.toString(36)} `;
	}
	return out.slice(0, bytes);
}

const SYSTEM = text(1, 8_000);
const TOOLS = Array.from({ length: 12 }, (_, i) => ({ name: `tool_${i}`, description: text(100 + i, 1_500), input_schema: { type: "object" } }));

/**
 * The request a session sends on turn `n`: every earlier turn, plus a cache
 * marker on the last message, the way a client moves its cache breakpoint.
 */
function turnRequest(n: number, opts: { turnBytes?: number; firstBytes?: number } = {}): Buffer {
	const messages: unknown[] = [];
	for (let i = 0; i <= n; i++) {
		const size = i === 0 ? (opts.firstBytes ?? 4_000) : (opts.turnBytes ?? 3_000);
		const content: Record<string, unknown> = { type: "text", text: text(1000 + i, size) };
		if (i === n) content["cache_control"] = { type: "ephemeral" };
		messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: [content] });
	}
	return Buffer.from(JSON.stringify({ model: "test-model", max_tokens: 4096, system: SYSTEM, tools: TOOLS, messages, stream: true }));
}

function record(id: string, bytes: Buffer, chain = "s1:request", session = "s1"): WireRecordInsert {
	return { id, session_id: session, source: "test", kind: "request", chain, timestamp: `2026-01-01T00:00:${id.padStart(6, "0").slice(-2)}.000Z`, bytes };
}

describe("putWireRecord / readWireRecord", () => {
	it("rebuilds every record byte for byte", async () => {
		const bodies = [
			...Array.from({ length: 12 }, (_, n) => turnRequest(n)),
			Buffer.from(JSON.stringify(JSON.parse(turnRequest(3).toString()), null, 2)),
			Buffer.from('data: {"type":"delta"}\n\ndata: [DONE]\n\n'),
			Buffer.from('{"truncated": "' + text(7, 5_000)),
			Buffer.alloc(0),
		];
		for (let i = 0; i < bodies.length; i++) assert.equal(await putWireRecord(t.db, record(String(i + 1), bodies[i]!)), "stored");
		for (let i = 0; i < bodies.length; i++) {
			const back = await readWireRecord(t.db, String(i + 1));
			assert.ok(back?.equals(bodies[i]!), `record ${i + 1} differs`);
		}
	});

	it("stores a growing session as increments, not as copies", async () => {
		let raw = 0;
		const n = 40;
		for (let i = 0; i < n; i++) {
			const body = turnRequest(i, { firstBytes: 60_000 });
			raw += body.length;
			await putWireRecord(t.db, record(String(i + 1), body));
		}
		const stats = await wireStats(t.db);
		assert.equal(stats.records, n);
		assert.equal(stats.rawBytes, raw);
		const stored = stats.blockBytes + stats.layoutBytes;
		// 40 requests of 90 KB to 200 KB are 5.6 MB raw. The increments are one 3 KB turn each.
		assert.ok(stored * 10 < raw, `stored ${stored} bytes for ${raw} raw`);
		const rows = (await t.db.prepare("SELECT id, parent_id, keep_head FROM wire_records ORDER BY timestamp").all()) as Array<{ id: string; parent_id: string | null; keep_head: number }>;
		assert.equal(rows[0]!.parent_id, null);
		for (const r of rows.slice(1)) assert.ok(r.parent_id !== null && r.keep_head > 0, `record ${r.id} has no parent`);
	});

	it("keeps a block that two sessions share once", async () => {
		await putWireRecord(t.db, record("a", turnRequest(5), "s1:request", "s1"));
		const before = await wireStats(t.db);
		await putWireRecord(t.db, record("b", turnRequest(5), "s2:request", "s2"));
		const after = await wireStats(t.db);
		assert.equal(after.blocks, before.blocks);
		assert.equal(after.blockBytes, before.blockBytes);
		assert.ok((await readWireRecord(t.db, "b"))?.equals(turnRequest(5)));
	});

	it("stores nothing for an id it already has", async () => {
		assert.equal(await putWireRecord(t.db, record("1", turnRequest(2))), "stored");
		const before = await wireStats(t.db);
		assert.equal(await putWireRecord(t.db, record("1", turnRequest(2))), "exists");
		assert.deepEqual(await wireStats(t.db), before);
	});

	it("starts a new root once a chain reaches its depth limit, and still rebuilds", async () => {
		for (let i = 0; i < 10; i++) await putWireRecord(t.db, record(String(i + 1), turnRequest(i)), { maxDepth: 3 });
		const depths = (await t.db.prepare("SELECT depth FROM wire_records ORDER BY timestamp").all()) as Array<{ depth: number }>;
		assert.ok(Math.max(...depths.map((d) => d.depth)) <= 3);
		assert.ok(depths.filter((d) => d.depth === 0).length >= 2);
		for (let i = 0; i < 10; i++) assert.ok((await readWireRecord(t.db, String(i + 1)))?.equals(turnRequest(i)));
	});

	it("never builds a chain deeper than the store's limit, whatever depth a caller asks for", async () => {
		for (let i = 0; i < 80; i++) await putWireRecord(t.db, record(String(i + 1), turnRequest(i)), { maxDepth: 1000 });
		const deepest = (await t.db.prepare("SELECT max(depth) AS d FROM wire_records").get()) as { d: number };
		assert.ok(deepest.d <= WIRE_MAX_DEPTH, `depth ${deepest.d}`);
		for (const i of [0, 40, 79]) assert.ok((await readWireRecord(t.db, String(i + 1)))?.equals(turnRequest(i)));
	});

	it("lists every id that starts with a prefix, whatever characters follow it", async () => {
		for (const id of ["s:r:1", "s:r:\u{1F642}", "s:r:\uFFFF", "s:r;x", "s:q:9"]) await putWireRecord(t.db, record(id, turnRequest(1)));
		assert.deepEqual([...(await wireRecordIdsWithPrefix(t.db, "s:r:"))].sort(), ["s:r:1", "s:r:\u{1F642}", "s:r:\uFFFF"].sort());
		assert.equal((await wireRecordIdsWithPrefix(t.db, "")).size, 5);
	});

	it("refuses to rebuild a record whose block was altered", async () => {
		await putWireRecord(t.db, record("1", turnRequest(4)));
		await t.db.prepare("UPDATE wire_blocks SET data = ?, codec = 'none' WHERE rowid = (SELECT MIN(rowid) FROM wire_blocks)").run(Buffer.from("tampered"));
		await assert.rejects(() => readWireRecord(t.db, "1"), /wire store/);
	});

	it("answers undefined for an id it does not hold", async () => {
		assert.equal(await readWireRecord(t.db, "missing"), undefined);
	});
});

describe("runSync with wire records", () => {
	function wireSource(bodies: Buffer[]): SessionSourceAdapter {
		return {
			source: "wire-test",
			async discover() {
				return [{ filePath: "wire-test://s1", project: "p", mtime: 1000, size: bodies.length, source: "wire-test" }];
			},
			async read(disc): Promise<ParsedSession> {
				return {
					session: {
						id: "s1", file_path: disc.filePath, project: "p", source: "wire-test", cwd: "", parent_session: null,
						started_at: "2026-01-01T00:00:00.000Z", last_line: bodies.length, last_modified: disc.mtime, analyzed_at: null,
						message_count: 0, branch_count: 0, name: null, tool_inventory: null,
					},
					messages: [],
					wire: bodies.map((b, i) => ({ ...record(String(i + 1), b), source: "wire-test" })),
					processedCount: bodies.length,
					processedTimestamp: disc.mtime,
					forksResolved: 0,
				};
			},
		};
	}

	it("stores the wire records a source returns, once, however often it syncs", async () => {
		const bodies = Array.from({ length: 6 }, (_, n) => turnRequest(n));
		const first = await runSync(t.db, [wireSource(bodies)]);
		assert.equal(first.bySource["wire-test"]?.wireAdded, 6);
		const again = await runSync(t.db, [wireSource(bodies)], { reread: true });
		assert.equal(again.bySource["wire-test"]?.wireAdded, 0);
		assert.equal((await wireStats(t.db)).records, 6);
		for (let i = 0; i < 6; i++) assert.ok((await readWireRecord(t.db, String(i + 1)))?.equals(bodies[i]!));
	});
});
