import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openAsyncDatabase } from "../../src/db/async-db.js";
import { migrate } from "../../src/db/schema.js";
import { putWireRecord } from "../../src/sync/wire-store.js";
import { parseWireArgs, renderWireStats, verifyWire } from "../../src/commands/wire.js";
import { capture } from "./cli-capture.js";

/** `prospect wire`: the read surface of the wire store, run through the standalone CLI. */

let tmpDir: string;
let dbPath: string;
const bodies = Array.from({ length: 5 }, (_, n) =>
	Buffer.from(JSON.stringify({ model: "m", system: "s".repeat(9_000), messages: Array.from({ length: n + 1 }, (_, i) => ({ role: "user", content: `turn ${i} `.repeat(800) })) })),
);

before(async () => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prospector-wire-"));
	dbPath = path.join(tmpDir, "wire.db");
	process.env["PROSPECTOR_DB_PATH"] = dbPath;
	const db = openAsyncDatabase(dbPath);
	await migrate(db);
	for (let i = 0; i < bodies.length; i++) {
		await putWireRecord(db, { id: `r${i}`, session_id: "s", source: "test", kind: "request", chain: "s:request", timestamp: `2026-01-01T00:00:0${i}.000Z`, bytes: bodies[i]! });
	}
	await db.close();
});

after(() => {
	delete process.env["PROSPECTOR_DB_PATH"];
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("parseWireArgs", () => {
	it("reads each action and its flags", () => {
		assert.deepEqual(parseWireArgs("stats --source test"), { action: "stats", source: "test" });
		assert.deepEqual(parseWireArgs("get r1 --out /tmp/x"), { action: "get", id: "r1", out: "/tmp/x" });
		assert.deepEqual(parseWireArgs("verify --since 2026-01-01"), { action: "verify", source: undefined, since: "2026-01-01" });
	});

	it("refuses a missing action, an unknown flag, and a get without one id", () => {
		assert.throws(() => parseWireArgs(""), /Usage: prospect wire/);
		assert.throws(() => parseWireArgs("stats --limit 3"), /unknown flag --limit/);
		assert.throws(() => parseWireArgs("get"), /one record id/);
		assert.throws(() => parseWireArgs("get a b"), /one record id/);
	});
});

describe("prospect wire", () => {
	it("reports the bodies and what the store spends on them", async () => {
		const { code, out } = await capture(["wire", "stats"]);
		assert.equal(code, 0);
		assert.match(out, /holds 5 bodies/);
		assert.match(out, /times less than the bodies/);
		assert.equal(renderWireStats({ records: 0, rawBytes: 0, blocks: 0, blockBytes: 0, layoutBytes: 0 }), "The wire store holds no bodies.");
	});

	it("writes one body's recorded bytes to a file", async () => {
		const out = path.join(tmpDir, "r3.bin");
		const { code } = await capture(["wire", "get", "r3", "--out", out]);
		assert.equal(code, 0);
		assert.ok(fs.readFileSync(out).equals(bodies[3]!));
	});

	it("verifies every body, and names the one whose block was altered", async () => {
		const ok = await capture(["wire", "verify"]);
		assert.match(ok.out, /All 5 bodies rebuild/);
		const db = openAsyncDatabase(dbPath);
		try {
			await db.prepare("UPDATE wire_blocks SET data = ?, codec = 'none' WHERE size = (SELECT MAX(size) FROM wire_blocks)").run(Buffer.from("altered"));
			const { checked, failed } = await verifyWire(db, {});
			assert.equal(checked, 5);
			assert.ok(failed.length > 0 && failed.every((f) => /does not rebuild/.test(f.error)));
		} finally {
			await db.close();
		}
	});
});
