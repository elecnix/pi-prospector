import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { AsyncDatabase, BUSY_TIMEOUT_MS } from "../../src/db/async-db.js";

function tempDbPath(): string {
	return `${os.tmpdir()}/prospect-async-db-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
}

/**
 * How long a probe waits for something that must not happen. A sleep would only
 * measure the runner's speed; the control test below runs the same probe against
 * work that must happen and asserts it started inside this window, so a body
 * that never started cannot pass for one blocked by the lock. A second is far
 * longer than a worker round trip, which leaves room for a loaded runner.
 */
const PROBE_MS = 1000;

/** Resolve true when `p` settles within `ms`, false when the window closes first. */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const window = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), ms)));
	try {
		return await Promise.race([p.then(() => true), window]);
	} finally {
		clearTimeout(timer);
	}
}

describe("AsyncDatabase worker bridge", () => {
	it("runs get/all/run against a worker thread", async () => {
		const dbPath = tempDbPath();
		const db = new AsyncDatabase(dbPath);
		try {
			await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
			const ins = db.prepare("INSERT INTO t (id, v) VALUES (?, ?)");
			const run = await ins.run(1, "hello");
			assert.equal(run.changes, 1);

			const all = (await db.prepare("SELECT * FROM t ORDER BY id").all()) as Array<Record<string, unknown>>;
			assert.equal(all.length, 1);
			assert.equal(all[0]!.v, "hello");

			const row = (await db.prepare("SELECT v FROM t WHERE id = ?").get(1)) as Record<string, unknown>;
			assert.equal(row.v, "hello");
		} finally {
			await db.close();
		}
	});

	it("transactions are exclusive: no outside stmt lands mid-transaction", async () => {
		const dbPath = tempDbPath();
		const db = new AsyncDatabase(dbPath);
		try {
			await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
			// The tx body awaits (simulating an fs/LLM yield) while holding the lock.
			const tx = db.transaction(async () => {
				await db.prepare("INSERT INTO t (id, v) VALUES (1, 'a')").run();
				await new Promise<void>((r) => setTimeout(r, 20));
			});
			// Fire the tx and concurrently an outside insert from a different async
			// context. It must wait for the tx to finish — if it landed inside,
			// its row would sit in the same transaction and could be rolled back.
			const outside = db.exec("INSERT INTO t (id, v) VALUES (99, 'outside')");
			await tx();
			await outside;
			const rows = (await db.prepare("SELECT id FROM t").all()) as Array<{ id: number }>;
			assert.deepEqual(rows.map((r) => r.id), [1, 99]);
		} finally {
			await db.close();
		}
	});

	it("transactions roll back atomically on throw", async () => {
		const dbPath = tempDbPath();
		const db = new AsyncDatabase(dbPath);
		try {
			await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
			const bad = db.transaction(async () => {
				await db.prepare("INSERT INTO t (id, v) VALUES (2, 'b')").run();
				throw new Error("boom");
			});
			await assert.rejects(() => bad());
			const count = ((await db.prepare("SELECT COUNT(*) c FROM t").get()) as { c: number }).c;
			assert.equal(count, 0);
		} finally {
			await db.close();
		}
	});

	it("deep-walks Buffer columns through the worker boundary", async () => {
		const dbPath = tempDbPath();
		const db = new AsyncDatabase(dbPath);
		try {
			await db.exec("CREATE TABLE blob (id INTEGER PRIMARY KEY, data BLOB)");
			await db.prepare("INSERT INTO blob (id, data) VALUES (1, ?)").run(new Uint8Array([1, 2, 3]));
			const row = (await db.prepare("SELECT data FROM blob WHERE id = 1").get()) as { data: number[] };
			assert.deepEqual(Array.from(row.data), [1, 2, 3]);
		} finally {
			await db.close();
		}
	});

	it("nested transactions use savepoints and commit independently", async () => {
		const dbPath = tempDbPath();
		const db = new AsyncDatabase(dbPath);
		try {
			await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");

			// Outer tx commits an inner tx and rolls back an inner savepoint; the
			// outer commits its own insert, and the savepoint rollback must not
			// undo the outer tx or the committed inner tx (better-sqlite3 nesting).
			const outer = db.transaction(async () => {
				await db.prepare("INSERT INTO t (id, v) VALUES (1, 'outer')").run();
				const inner = db.transaction(async () => {
					await db.prepare("INSERT INTO t (id, v) VALUES (2, 'committed')").run();
				});
				await inner();
				const rolled = db.transaction(async () => {
					await db.prepare("INSERT INTO t (id, v) VALUES (3, 'rolled')").run();
					throw new Error("inner rollback");
				});
				await assert.rejects(() => rolled());
			});
			await outer();

			const rows = ((await db.prepare("SELECT id, v FROM t ORDER BY id").all()) as Array<{ id: number; v: string }>);
			assert.deepEqual(rows, [
				{ id: 1, v: "outer" },
				{ id: 2, v: "committed" },
			]);
		} finally {
			await db.close();
		}
	});

	it("opens a file read-only: writes fail, and a missing file is an error on every call, not a new database", async () => {
		const dbPath = tempDbPath();
		const writer = new AsyncDatabase(dbPath);
		await writer.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
		await writer.close();
		const reader = new AsyncDatabase(dbPath, { readonly: true });
		try {
			assert.deepEqual(await reader.prepare("SELECT COUNT(*) AS n FROM t").get(), { n: 0 });
			await assert.rejects(reader.prepare("INSERT INTO t (id) VALUES (1)").run(), /readonly/);
		} finally {
			await reader.close();
		}

		const missing = tempDbPath();
		const absent = new AsyncDatabase(missing, { readonly: true });
		await assert.rejects(absent.prepare("SELECT 1").get(), /unable to open|does not exist/);
		await assert.rejects(absent.prepare("SELECT 1").get(), /unable to open|does not exist/);
		await absent.close();
		assert.equal(fs.existsSync(missing), false);
	});

	it("waits out another connection's write lock instead of failing with 'database is locked'", async () => {
		const dbPath = tempDbPath();
		const writer = new AsyncDatabase(dbPath);
		const second = new AsyncDatabase(dbPath);
		try {
			await writer.pragma("journal_mode = WAL");
			await writer.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
			const reader = new AsyncDatabase(dbPath, { readonly: true });
			try {
				for (const db of [writer, second, reader]) assert.deepEqual(await db.pragma("busy_timeout"), [{ timeout: BUSY_TIMEOUT_MS }]);
				// The writer holds the write lock across an await, as a sync batch does. Its
				// body signals after the INSERT, which in WAL takes the lock and keeps it
				// until COMMIT: the lock is known to be held, rather than assumed after a sleep.
				let lockHeld!: () => void;
				const holding = new Promise<void>((r) => (lockHeld = r));
				let release!: () => void;
				const held = new Promise<void>((r) => (release = r));
				const tx = writer.transaction(async () => {
					await writer.prepare("INSERT INTO t (id) VALUES (1)").run();
					lockHeld();
					await held;
				})();
				await holding;
				// A reader is never blocked in WAL mode, and a second writer waits for the lock.
				assert.deepEqual(await reader.prepare("SELECT COUNT(*) AS n FROM t").get(), { n: 0 });
				const waiting = second.prepare("INSERT INTO t (id) VALUES (2)").run();
				// Release even when the probe fails: the writer's body is parked on `held`, and
				// its connection's close queues behind that transaction, so a skipped release
				// hangs the run instead of reporting the failure.
				try {
					assert.equal(await settlesWithin(waiting, PROBE_MS), false, "the second writer finished while the first held the write lock");
				} finally {
					release();
				}
				await tx;
				assert.equal((await waiting).changes, 1);
			} finally {
				await reader.close();
			}
		} finally {
			await second.close();
			await writer.close();
		}
	});

	it("an immediate transaction takes the write lock before its body runs", async () => {
		const dbPath = tempDbPath();
		const first = new AsyncDatabase(dbPath);
		const second = new AsyncDatabase(dbPath);
		try {
			await first.pragma("journal_mode = WAL");
			await first.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
			// Open the second worker's connection now, so its startup is not inside the
			// window the probe measures.
			assert.deepEqual(await second.prepare("SELECT COUNT(*) AS n FROM t").get(), { n: 0 });
			let lockHeld!: () => void;
			const holding = new Promise<void>((r) => (lockHeld = r));
			let release!: () => void;
			const held = new Promise<void>((r) => (release = r));
			const firstTx = first.transaction(async () => {
				await first.prepare("INSERT INTO t (id) VALUES (1)").run();
				lockHeld();
				await held;
			})();
			await holding;
			let bodyStarted!: () => void;
			const started = new Promise<void>((r) => (bodyStarted = r));
			const secondTx = second.transaction(async () => {
				bodyStarted();
				await second.prepare("INSERT INTO t (id) VALUES (2)").run();
			}, { immediate: true })();
			// BEGIN IMMEDIATE waits on the held lock, so the body cannot start. Release in a
			// finally: a skipped release leaves the first transaction parked, and the
			// connections below then wait on it forever instead of failing the test.
			try {
				assert.equal(await settlesWithin(started, PROBE_MS), false, "the body ran while another connection held the write lock");
			} finally {
				release();
			}
			await firstTx;
			await secondTx;
			assert.deepEqual(await first.prepare("SELECT id FROM t ORDER BY id").all(), [{ id: 1 }, { id: 2 }]);
		} finally {
			await second.close();
			await first.close();
		}
	});

	// The control for the probe above: the same window, the same held lock, and a
	// transaction whose body really does start at once. Without this, a body that
	// never started would be indistinguishable from one blocked by the lock.
	it("a deferred transaction's body starts while another connection holds the write lock", async () => {
		const dbPath = tempDbPath();
		const first = new AsyncDatabase(dbPath);
		const second = new AsyncDatabase(dbPath);
		try {
			await first.pragma("journal_mode = WAL");
			await first.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
			assert.deepEqual(await second.prepare("SELECT COUNT(*) AS n FROM t").get(), { n: 0 });
			let lockHeld!: () => void;
			const holding = new Promise<void>((r) => (lockHeld = r));
			let release!: () => void;
			const held = new Promise<void>((r) => (release = r));
			const firstTx = first.transaction(async () => {
				await first.prepare("INSERT INTO t (id) VALUES (1)").run();
				lockHeld();
				await held;
			})();
			await holding;
			let bodyStarted!: () => void;
			const started = new Promise<void>((r) => (bodyStarted = r));
			// Deferred: BEGIN takes no lock, so the body starts, and its INSERT waits
			// on the busy timeout instead.
			const secondTx = second.transaction(async () => {
				bodyStarted();
				await second.prepare("INSERT INTO t (id) VALUES (2)").run();
			})();
			try {
				assert.equal(await settlesWithin(started, PROBE_MS), true, "the probe window is too short to see a body run");
			} finally {
				release();
			}
			await firstTx;
			await secondTx;
			assert.deepEqual(await first.prepare("SELECT id FROM t ORDER BY id").all(), [{ id: 1 }, { id: 2 }]);
		} finally {
			await second.close();
			await first.close();
		}
	});

	it("nests a transaction inside an immediate one, where the write lock is already held", async () => {
		const db = new AsyncDatabase(tempDbPath());
		try {
			await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
			// The migration's shape: an immediate outer, with functions it calls opening
			// their own transaction, which becomes a savepoint.
			await db.transaction(async () => {
				await db.prepare("INSERT INTO t (id) VALUES (1)").run();
				const inner = db.transaction(async () => {
					await db.prepare("INSERT INTO t (id) VALUES (2)").run();
				}, { immediate: true });
				await inner();
			}, { immediate: true })();
			assert.deepEqual(await db.prepare("SELECT id FROM t ORDER BY id").all(), [{ id: 1 }, { id: 2 }]);
		} finally {
			await db.close();
		}
	});

	it("refuses an immediate transaction inside a deferred one, which cannot take the write lock", async () => {
		const db = new AsyncDatabase(tempDbPath());
		try {
			await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
			// A savepoint cannot take a lock its outer transaction does not hold, so the
			// request would be dropped: the first write of the outer would then fail with
			// SQLITE_BUSY_SNAPSHOT instead of waiting on the busy timeout.
			await assert.rejects(
				db.transaction(async () => {
					const inner = db.transaction(async () => {
						await db.prepare("INSERT INTO t (id) VALUES (2)").run();
					}, { immediate: true });
					await inner();
				})(),
				/BEGIN IMMEDIATE cannot be taken inside a deferred transaction/,
			);
			assert.deepEqual(await db.prepare("SELECT COUNT(*) AS n FROM t").get(), { n: 0 });
		} finally {
			await db.close();
		}
	});
	it("refuses a begin mode it does not know, instead of starting a deferred transaction", async () => {
		const db = new AsyncDatabase(tempDbPath());
		try {
			await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
			// Each of these once ran a plain BEGIN, so a caller that asked for the write lock
			// got the deferred upgrade this branch exists to avoid.
			for (const mode of ["immediate", "EXCLUSIVE", "BEGIN IMMEDIATE", ""]) {
				await assert.rejects(db.invoke("begin", mode), { message: `unknown begin mode: "${mode}"` });
			}
			// No transaction was left open: a real one still begins and commits.
			await db.transaction(async () => {
				await db.prepare("INSERT INTO t (id) VALUES (1)").run();
			}, { immediate: true })();
			assert.deepEqual(await db.prepare("SELECT id FROM t").all(), [{ id: 1 }]);
		} finally {
			await db.close();
		}
	});
});
