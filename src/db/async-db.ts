import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import type { RunResult } from "better-sqlite3";
import { Type, type Static } from "typebox";

/**
 * Async SQLite driver backed by a worker thread.
 *
 * better-sqlite3 is a synchronous-only C binding: a statement run on the main
 * thread blocks pi's single-threaded event loop (the freeze /prospect-sync and
 * /prospect-analyze caused). There is no genuinely-async sqlite driver for
 * Node with better-sqlite3's ergonomics — libsql's local `file:` mode wraps the
 * sync engine and still blocks. The sound fix is to move sqlite *off* the main
 * thread: this module owns a `node:worker_threads` Worker that runs every
 * statement on its own better-sqlite3 connection, exposing an `await`-based
 * API. The main thread stays free to serve the TUI while a long sync/analyze
 * runs. (See `scripts/async-probe.mjs`: a worker-backed write leaves the event
 * loop free while the same work on the main thread stops it entirely.)
 *
 * Concurrency is single-flight:
 *  - A per-`AsyncDatabase` promise-chain mutex serialises normal invokes.
 *  - `transaction()` holds that mutex for the *whole* body, so no outside
 *    statement can land between BEGIN and COMMIT/ROLLBACK (better-sqlite3's
 *    sync transactions never needed this because nothing else could run).
 *    Statement calls made from inside the transaction body are tagged with an
 *    AsyncLocalStorage context and bypass the outer mutex — the transaction
 *    already holds it — so a body that awaits fs or an LLM call cannot deadlock
 *    against itself while still excluding concurrent writers.
 */

/**
 * How long a statement waits for another connection's lock before it fails
 * with "database is locked". Every connection sets it, so a sync, an analyze,
 * a fingerprint and a usage report can run at once. In WAL mode a reader waits
 * only on a checkpoint or a recovery; a writer waits for the other writer's
 * transaction, and a sync batch can hold one for seconds. The driver's own
 * default is 5 s, which a long batch can outlast.
 */
export const BUSY_TIMEOUT_MS = 30_000;

/**
 * How to open the database. `readonly` opens an existing file for reading: no
 * statement can write it, and a missing file is an error rather than a new,
 * empty database.
 */
export const OpenOptions = Type.Object({ readonly: Type.Optional(Type.Boolean()) });
export type OpenOptions = Static<typeof OpenOptions>;

/**
 * How to start a transaction. `immediate` starts it with `BEGIN IMMEDIATE`, which
 * takes the write lock now rather than at the first write; see {@link AsyncDatabase.transaction}.
 */
export const TransactionOptions = Type.Object({ immediate: Type.Optional(Type.Boolean()) });
export type TransactionOptions = Static<typeof TransactionOptions>;

interface WorkerMsg {
	id: number;
	op: string;
	sql?: string;
	params?: unknown;
}

interface Pending {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
}

/**
 * Which kind of transaction the current async context is inside: `immediate`
 * when the outermost one took the write lock at BEGIN, `deferred` when it did
 * not. A savepoint cannot take a lock its outer transaction does not hold, so
 * the kind decides whether a nested `{ immediate: true }` can be honoured.
 */
type TransactionKind = "immediate" | "deferred";
const IN_TX = new AsyncLocalStorage<TransactionKind>();

/**
 * The `execArgv` for the sqlite worker, or undefined to inherit the parent's.
 *
 * The worker imports only better-sqlite3 and node builtins, so when Node strips
 * types itself (`process.features.typescript`) it runs the `.ts` source with no
 * loader. Inheriting a loader such as `--import tsx` gives every worker its own
 * hooks thread, and every database open pays for it: about 1.4 s of wall time
 * per worker under load, against 0.2 s without.
 */
export function workerExecArgv(ext: string, typescript: string | false | undefined): string[] | undefined {
	return ext === ".ts" && typescript ? [] : undefined;
}

export class AsyncStatement {
	#db: AsyncDatabase;
	#sql: string;

	constructor(db: AsyncDatabase, sql: string) {
		this.#db = db;
		this.#sql = sql;
	}

	get sql(): string {
		return this.#sql;
	}

	/** Run and return the first row (or undefined). */
	get(...params: unknown[]): Promise<unknown> {
		return this.#db.invoke("get", this.#sql, params);
	}

	/** Run and return all rows. */
	all(...params: unknown[]): Promise<unknown[]> {
		return this.#db.invoke("all", this.#sql, params) as Promise<unknown[]>;
	}

	/** Run with no result. */
	run(...params: unknown[]): Promise<RunResult> {
		return this.#db.invoke("run", this.#sql, params) as Promise<RunResult>;
	}
}

export class AsyncDatabase {
	#worker: Worker;
	#nextId = 0;
	#pending = new Map<number, Pending>();
	/** Single-flight promise chain; the tail of the currently-running work. */
	#tail: Promise<unknown> = Promise.resolve();
	#spSeq = 0;

	constructor(path: string, options: OpenOptions = {}) {
		// The worker script is this module's sibling in both source (tsx) and dist.
		// Match the current module's extension so we find the compiled `.js` in
		// dist and the `.ts` source under tsx.
		const here = dirname(fileURLToPath(import.meta.url));
		const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
		const workerFile = join(here, `async-db-worker${ext}`);
		const features = process.features as { typescript?: string | false };
		this.#worker = new Worker(workerFile, {
			workerData: { dbPath: path, readonly: options.readonly === true, timeout: BUSY_TIMEOUT_MS },
			execArgv: workerExecArgv(ext, features.typescript),
		});
		this.#worker.on("message", (msg: { id: number; ok: boolean; value?: unknown; error?: { message: string; stack?: string; code?: string } }) => {
			const p = this.#pending.get(msg.id);
			if (!p) return;
			this.#pending.delete(msg.id);
			if (msg.ok) p.resolve(msg.value);
			else {
				const e = new Error(msg.error?.message ?? "sqlite worker error");
				if (msg.error?.stack) e.stack = msg.error.stack;
				// Preserve the driver code (SQLITE_CONSTRAINT_UNIQUE etc.) so callers can
				// recognise idempotency collisions; was already an Error, so carry it.
				if (msg.error?.code) (e as Error & { code?: string }).code = msg.error.code;
				p.reject(e);
			}
		});
		this.#worker.on("error", (e) => {
			this.#rejectAll(new Error(`async-db worker crashed: ${e.message}`));
		});
	}

	/** Synchronously obtain a (cached) statement handle; the async ops await. */
	prepare(sql: string): AsyncStatement {
		return new AsyncStatement(this, sql);
	}

	async exec(sql: string): Promise<void> {
		await this.invoke("exec", sql);
	}

	async pragma(stmt: string): Promise<unknown> {
		return this.invoke("pragma", stmt);
	}

	/**
	 * Run `fn` inside a transaction. Returns the function to call (mirrors
	 * better-sqlite3's `db.transaction(fn)()` shape), but async. The transaction
	 * holds the exclusive mutex for the whole body, so no concurrent statement
	 * can enter the open transaction; on throw it rolls back.
	 *
	 * `options.immediate` starts it with `BEGIN IMMEDIATE`, which takes the write
	 * lock now rather than at the first write. A deferred transaction that reads
	 * first can find, at its first write, that another connection committed since
	 * its snapshot started; SQLite then fails it with SQLITE_BUSY_SNAPSHOT instead
	 * of invoking the busy handler, so it does not wait. A caller whose body must
	 * not lose that race — the migration — takes the lock up front and waits on
	 * the busy timeout like any other writer.
	 *
	 * A nested transaction is a savepoint, and SQLite cannot take a lock from
	 * inside one. The flag is therefore honoured only by the outermost
	 * transaction: nesting `{ immediate: true }` inside an immediate one is fine
	 * (the lock is already held), and inside a deferred one it throws, because the
	 * savepoint would neither take the lock nor wait for it.
	 */
	transaction<R>(fn: () => Promise<R>, options: TransactionOptions = {}): () => Promise<R> {
		return () => {
			// Nested transaction: we are already inside an open transaction (the IN_TX
			// context is set and the outer tx holds the mutex). better-sqlite3 nests
			// these with savepoints; we must too, and must NOT re-acquire the outer
			// mutex here — `#exclusive` chains onto `#tail`, which the outer
			// transaction already holds while waiting for its body, so re-entering it
			// would self-deadlock. The worker's `exec` op runs the savepoint SQL.
			const kind = IN_TX.getStore();
			if (kind) {
				return IN_TX.run(kind, async () => {
					if (options.immediate === true && kind === "deferred") {
						throw new Error(
							"BEGIN IMMEDIATE cannot be taken inside a deferred transaction: a savepoint does not take the write lock, so the outer transaction's first write would fail with SQLITE_BUSY_SNAPSHOT instead of waiting on the busy timeout. Start the outermost transaction with { immediate: true }. "
						);
					}
					const name = `sp${++this.#spSeq}`;
					await this.invoke("exec", `SAVEPOINT ${name}`);
					let ok = false;
					try {
						const result = await fn();
						ok = true;
						return result;
					} finally {
						if (ok) await this.invoke("exec", `RELEASE ${name}`);
						else {
							await this.invoke("exec", `ROLLBACK TO ${name}`);
							await this.invoke("exec", `RELEASE ${name}`);
						}
					}
				});
			}
			// Top-level transaction: hold the whole body under the exclusive mutex so
			// no outside statement can land between BEGIN and COMMIT/ROLLBACK. The
			// IN_TX context makes every inner statement bypass the mutex the tx
			// already holds — an ordered invoke inside the tx must not chain onto
			// the tail again, or it would wait on its own completion.
			return this.#exclusive(() =>
				IN_TX.run(options.immediate ? "immediate" : "deferred", async () => {
					// The worker reads the sql of a `begin` as its mode: "IMMEDIATE" or nothing.
					await this.invoke("begin", options.immediate ? "IMMEDIATE" : undefined);
					let ok = false;
					try {
						const result = await fn();
						ok = true;
						return result;
					} finally {
						await this.invoke(ok ? "commit" : "rollback");
					}
				}),
			);
		};
	}

	async close(): Promise<void> {
		await this.invoke("close");
		this.#worker.terminate();
	}

	invoke(op: string, sql?: string, params?: unknown[]): Promise<unknown> {
		// Calls made from inside an open transaction bypass the outer mutex (the
		// transaction holds it); everything else is serialised behind it.
		if (IN_TX.getStore()) {
			return this.#send(op, sql, params);
		}
		return this.#exclusive(() => this.#send(op, sql, params));
	}

	/** Hold the single-flight mutex through `fn`; later callers wait on it. */
	#exclusive<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.#tail.then(fn);
		// The chain waits for the actual work, surviving throws.
		this.#tail = run.catch(() => undefined);
		return run;
	}

	#send(op: string, sql?: string, params?: unknown[]): Promise<unknown> {
		const id = ++this.#nextId;
		return new Promise<unknown>((resolve, reject) => {
			this.#pending.set(id, { resolve, reject });
			this.#worker.postMessage({
				id,
				op,
				sql,
				params: params && params.length > 0 ? params : undefined,
			});
		});
	}

	#rejectAll(e: Error) {
		for (const [, p] of this.#pending) p.reject(e);
		this.#pending.clear();
	}
}

/** Open an async (worker-backed) connection wrapping better-sqlite3. */
export function openAsyncDatabase(path: string, options: OpenOptions = {}): AsyncDatabase {
	return new AsyncDatabase(path, options);
}