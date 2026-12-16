/**
 * A Pi session file that lost its header line.
 *
 * Pi writes a session's header as the first line of its file and writes the file's name,
 * `<timestamp>_<uuid>.jsonl`, from the same session id and start time. So when the header is
 * missing, the name is the only record left of both, and sync reads the session from the file.
 * The summary counts the file as a recovered header and reports no error for it.
 *
 * A file that its name cannot stand in for still fails with the class `no-session-header`:
 * one whose name carries no session id, one whose first line is not an entry, and a header
 * that carries no id.
 *
 * Every transcript here is invented.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runSync } from "../../src/sync/index.js";
import { setBatchLimitsForTests } from "../../src/sync/line-batches.js";
import { PiFileSource } from "../../src/sync/sources/pi/index.js";
import { PiSubagentSource } from "../../src/sync/sources/pi-subagent/index.js";
import { HEADERLESS_PI_FILE, HEADERLESS_PI_ROLES, HEADERLESS_PI_SESSION, HEADERLESS_PI_STARTED_AT, headerlessPiSessionLines } from "../fixtures/pi-session.js";
import { makeTempRoot, messageLine, tempDb, writeJsonl } from "./helpers.js";

const PROJECT_DIR = "--tmp-proj--";
const PARENT = "aaaa0001-bbbb-cccc-dddd-eeeeeeeeeeee";

/** A session tree with one headerless session, under the name pi gives it. */
function writeHeaderless(root: string, lines: string[]): string {
	const dir = path.join(root, PROJECT_DIR);
	writeJsonl(dir, HEADERLESS_PI_FILE, lines);
	return root;
}

describe("a Pi session file whose header line is missing", () => {
	it("indexes the session under the id and start time its file name records, and reports no error", async () => {
		const { db, close } = await tempDb();
		const fx = makeTempRoot("prospect-headerless-");
		try {
			const sessions = writeHeaderless(fx.root, headerlessPiSessionLines());
			const result = await runSync(db, [new PiFileSource(sessions)], {});
			assert.deepEqual(result.errors, []);
			assert.deepEqual(result.bySource["pi"], {
				visited: 1,
				sessionsAdded: 1,
				messagesAdded: HEADERLESS_PI_ROLES.length,
				sessionFieldsChanged: 0,
				extrasAdded: 0,
				eventsAdded: 0,
				rebuiltSkipped: 0,
				wireAdded: 0,
				wireStoredWhole: 0,
				twinsLinked: 0,
				twinCopiesDropped: 0,
				twinCopiesKept: 0,
				headersRecovered: 1,
				errors: {},
			});

			const row = (await db.prepare("SELECT id, source, project, cwd, parent_session, parent_kind, started_at, tool_inventory FROM sessions").all()) as Record<string, unknown>[];
			assert.deepEqual(row, [{ id: HEADERLESS_PI_SESSION, source: "pi", project: "tmp-proj", cwd: "", parent_session: null, parent_kind: null, started_at: HEADERLESS_PI_STARTED_AT, tool_inventory: null }]);

			const messages = (await db.prepare("SELECT session_id, role FROM messages ORDER BY rowid").all()) as Array<{ session_id: string; role: string }>;
			assert.deepEqual(messages, HEADERLESS_PI_ROLES.map((role) => ({ session_id: HEADERLESS_PI_SESSION, role })));
		} finally {
			fx.cleanup();
			await close();
		}
	});

	it("stores the session once, however often sync reads the file again", async () => {
		const { db, close } = await tempDb();
		const fx = makeTempRoot("prospect-headerless-");
		try {
			const sessions = writeHeaderless(fx.root, headerlessPiSessionLines());
			await runSync(db, [new PiFileSource(sessions)], {});
			const skipped = await runSync(db, [new PiFileSource(sessions)], {});
			assert.equal(skipped.sessionsSkipped, 1);
			const reread = await runSync(db, [new PiFileSource(sessions)], { reread: true });
			assert.equal(reread.bySource["pi"]!.messagesAdded, 0);
			assert.equal(reread.bySource["pi"]!.sessionFieldsChanged, 0);
			assert.equal(reread.bySource["pi"]!.headersRecovered, 1);
			assert.equal((await db.prepare("SELECT count(*) AS n FROM sessions WHERE id = ?").get(HEADERLESS_PI_SESSION))!.n, 1);
			assert.equal((await db.prepare("SELECT count(*) AS n FROM messages WHERE session_id = ?").get(HEADERLESS_PI_SESSION))!.n, HEADERLESS_PI_ROLES.length);
		} finally {
			fx.cleanup();
			await close();
		}
	});

	for (const [name, blanks, limits] of [
		["the entry on the first line", 0, null],
		["the entry after blank lines", 4, null],
		["a first batch too short to hold the first entry", 0, { maxLines: 2, maxBytes: 1e9, chunkBytes: 64 }],
	] as const) {
		it(`finds the missing header with ${name}`, async () => {
			const { db, close } = await tempDb();
			const fx = makeTempRoot("prospect-headerless-");
			try {
				setBatchLimitsForTests(limits);
				const sessions = writeHeaderless(fx.root, [...Array<string>(blanks).fill(""), ...headerlessPiSessionLines()]);
				const result = await runSync(db, [new PiFileSource(sessions)], {});
				assert.deepEqual(result.errors, []);
				assert.equal(result.bySource["pi"]!.headersRecovered, 1);
				assert.equal(result.messagesInserted, HEADERLESS_PI_ROLES.length);
			} finally {
				setBatchLimitsForTests(null);
				fx.cleanup();
				await close();
			}
		});
	}

	it("leaves a headered session beside it indexed from its header alone", async () => {
		const { db, close } = await tempDb();
		const fx = makeTempRoot("prospect-headerless-");
		try {
			const sessions = writeHeaderless(fx.root, headerlessPiSessionLines());
			const other = "11111111-2222-4333-a444-555555555555";
			writeJsonl(path.join(sessions, PROJECT_DIR), `2026-03-12T09-00-00-000Z_${other}.jsonl`, [
				JSON.stringify({ type: "session", version: 3, id: other, timestamp: "2026-03-12T09:00:00.000Z", cwd: "/home/user/proj" }),
				messageLine(other, 1, "user", "hello", "2026-03-12T09:00:05Z"),
			]);
			const result = await runSync(db, [new PiFileSource(sessions)], {});
			assert.deepEqual(result.errors, []);
			assert.equal(result.bySource["pi"]!.headersRecovered, 1);
			assert.equal(result.bySource["pi"]!.sessionsAdded, 2);
			const started = (await db.prepare("SELECT id, cwd FROM sessions WHERE id = ?").get(other)) as { cwd: string };
			assert.equal(started.cwd, "/home/user/proj", "a session with a header keeps what its header says");
		} finally {
			fx.cleanup();
			await close();
		}
	});
});

describe("files a file name cannot stand in for still fail as `no-session-header`", () => {
	const PARENT_FILE = `2026-03-12T08-00-00-000Z_${PARENT}.jsonl`;

	/** A child run's session file, `session.jsonl` directly inside a `run-N` directory. */
	function writeChildRun(root: string): string {
		const dir = path.join(root, PROJECT_DIR, PARENT_FILE.slice(0, -".jsonl".length), "2b83bd26", "run-0");
		writeJsonl(dir, "session.jsonl", headerlessPiSessionLines());
		return path.join(dir, "session.jsonl");
	}

	it("a first line that is not an entry", async () => {
		const { db, close } = await tempDb();
		const fx = makeTempRoot("prospect-headerless-");
		try {
			const sessions = writeHeaderless(fx.root, ["not a header", ...headerlessPiSessionLines()]);
			const result = await runSync(db, [new PiFileSource(sessions)], {});
			const file = path.join(sessions, PROJECT_DIR, HEADERLESS_PI_FILE);
			assert.deepEqual(result.errors, [`${file}: No session header: ${file}`]);
			assert.deepEqual(result.bySource["pi"]!.errors, { "no-session-header": 1 });
			assert.equal((await db.prepare("SELECT count(*) AS n FROM sessions").get())!.n, 0);
			assert.equal(result.bySource["pi"]!.headersRecovered, 0);
		} finally {
			fx.cleanup();
			await close();
		}
	});

	it("a header line that carries no id", async () => {
		const { db, close } = await tempDb();
		const fx = makeTempRoot("prospect-headerless-");
		try {
			const sessions = writeHeaderless(fx.root, [JSON.stringify({ type: "session", version: 3, timestamp: "2026-03-12T09:41:07.318Z", cwd: "/home/user/proj" })]);
			const result = await runSync(db, [new PiFileSource(sessions)], {});
			assert.deepEqual(result.bySource["pi"]!.errors, { "no-session-header": 1 });
			assert.equal((await db.prepare("SELECT count(*) AS n FROM sessions").get())!.n, 0);
		} finally {
			fx.cleanup();
			await close();
		}
	});

	it("a child run's session.jsonl, which has no id in its name, from either Pi source", async () => {
		for (const make of [(root: string) => new PiFileSource(root), (root: string) => new PiSubagentSource(root)]) {
			const { db, close } = await tempDb();
			const fx = makeTempRoot("prospect-headerless-");
			try {
				const file = writeChildRun(fx.root);
				const source = make(fx.root).source;
				const result = await runSync(db, [make(fx.root)], {});
				assert.deepEqual(result.bySource[source]!.errors, { "no-session-header": 1 }, source);
				assert.equal((await db.prepare("SELECT count(*) AS n FROM sessions").get())!.n, 0, source);
				assert.equal(fs.existsSync(file), true);
			} finally {
				fx.cleanup();
				await close();
			}
		}
	});
});
