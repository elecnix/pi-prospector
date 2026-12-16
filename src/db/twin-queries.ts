/**
 * Twins: one conversation that two sources recorded, such as a harness's own
 * transcript and a gateway's log of the requests it sent. The ids the provider
 * handed out (tool-call ids, response ids) are the same in both records, so a
 * distinctive id shared by two sessions ties them together.
 *
 * `twin_keys` maps each such id to the sessions whose messages carry it. Sync adds
 * the keys of the messages it stores, and the migration builds the table from the
 * messages table when it is missing or its rules changed.
 *
 * `session_twins` holds the sessions of a secondary source that the sync stores as
 * a link to their twin instead of as a copy, with the cursor the link is read from.
 * `twin_sweeps` holds, per index whose sessions count as primary, how far the
 * sync has looked for twins of copies it stored earlier.
 */
import type { AsyncDatabase } from "./async-db.js";
import type { MessageInsert } from "./queries.js";
import { removeSessionTerms } from "./keyword-queries.js";

/**
 * Shortest id that counts as evidence. A provider can hand out short ids such as
 * `call_1` to every session, so two sessions sharing one proves nothing.
 */
export const TWIN_KEY_MIN_LENGTH = 16;

/** Bumped when the rules for which ids become keys change; the migration then rebuilds the table. */
const TWIN_KEY_RULES = "twin key rules v1";

const TWIN_KEYS_SQL = `CREATE TABLE twin_keys (
	/* ${TWIN_KEY_RULES}: assistant tool-call ids and provider message ids of ${TWIN_KEY_MIN_LENGTH}+ characters */
	key TEXT NOT NULL,
	session_id TEXT NOT NULL,
	PRIMARY KEY (key, session_id)
) WITHOUT ROWID`;

/** Messages read per page when the table is built from the messages table, or swept. */
const PAGE = 2000;

export type TwinKeySource = Pick<MessageInsert, "session_id" | "role" | "tool_calls" | "provider_message_id">;

/** The twin keys of one message: `call:<id>` per distinctive tool-call id, `resp:<id>` for a distinctive provider message id. */
export function messageTwinKeys(m: TwinKeySource): string[] {
	if (m.role !== "assistant") return [];
	const keys: string[] = [];
	if (m.provider_message_id && m.provider_message_id.length >= TWIN_KEY_MIN_LENGTH) keys.push(`resp:${m.provider_message_id}`);
	if (m.tool_calls) {
		let calls: unknown;
		try {
			calls = JSON.parse(m.tool_calls);
		} catch {
			calls = undefined;
		}
		if (Array.isArray(calls)) {
			for (const call of calls) {
				const id = (call as { id?: unknown } | null)?.id;
				if (typeof id === "string" && id.length >= TWIN_KEY_MIN_LENGTH) keys.push(`call:${id}`);
			}
		}
	}
	return keys;
}

/** The distinct twin keys of a set of messages. */
export function twinKeysOf(messages: readonly TwinKeySource[]): string[] {
	const keys = new Set<string>();
	for (const m of messages) for (const k of messageTwinKeys(m)) keys.add(k);
	return [...keys];
}

function keysBySession(messages: readonly TwinKeySource[]): Map<string, Set<string>> {
	const out = new Map<string, Set<string>>();
	for (const m of messages) {
		const keys = messageTwinKeys(m);
		if (keys.length === 0) continue;
		const set = out.get(m.session_id) ?? new Set<string>();
		for (const k of keys) set.add(k);
		out.set(m.session_id, set);
	}
	return out;
}

/** Add the twin keys of `messages`. Sync calls it with the messages a batch stored, in that batch's transaction. */
export async function addTwinKeys(db: AsyncDatabase, messages: readonly TwinKeySource[]): Promise<void> {
	const insert = db.prepare("INSERT OR IGNORE INTO twin_keys (key, session_id) SELECT value, ? FROM json_each(?)");
	for (const [sessionId, keys] of keysBySession(messages)) await insert.run(sessionId, JSON.stringify([...keys]));
}

/**
 * Create `twin_keys` when it is missing or was written under other rules, and fill it
 * from the messages table. The migration runs it inside its transaction, so a build
 * that stops partway leaves the database as it was, and the next open builds again.
 */
export async function ensureTwinKeys(db: AsyncDatabase): Promise<void> {
	if (await hasTwinKeys(db)) return;
	await db.exec(`DROP TABLE IF EXISTS twin_keys; ${TWIN_KEYS_SQL};`);
	const page = db.prepare(
		`SELECT rowid, session_id, role, tool_calls, provider_message_id FROM messages
		  WHERE rowid > ? AND role = 'assistant' ORDER BY rowid LIMIT ?`,
	);
	let after = 0;
	for (;;) {
		const rows = (await page.all(after, PAGE)) as Array<TwinKeySource & { rowid: number }>;
		const last = rows[rows.length - 1];
		if (!last) break;
		await addTwinKeys(db, rows);
		after = last.rowid;
	}
}

/** Whether a database has a usable twin key table, for one opened read-only, which cannot build it. */
export async function hasTwinKeys(db: AsyncDatabase): Promise<boolean> {
	const stored = (await db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'twin_keys'").get()) as { sql: string } | undefined;
	return stored?.sql.includes(TWIN_KEY_RULES) === true;
}

/** Exported so a test can read its query plan: each key is a search of the primary key, never a scan. */
export const FIND_TWIN_SQL = `
	SELECT k.session_id FROM twin_keys k JOIN sessions s ON s.id = k.session_id
	 WHERE k.key IN (SELECT value FROM json_each(?)) AND s.source NOT IN (SELECT value FROM json_each(?))
	 LIMIT 1`;

/** Exported so a test can read its query plan. */
export const SESSIONS_WITH_TWIN_KEYS_SQL = `
	SELECT k.key, k.session_id, s.source FROM twin_keys k JOIN sessions s ON s.id = k.session_id
	 WHERE k.key IN (SELECT value FROM json_each(?)) AND s.source IN (SELECT value FROM json_each(?))`;

/** A session, outside `exclude` sources, whose messages carry one of `keys`. */
export async function findTwinSession(db: AsyncDatabase, keys: readonly string[], exclude: readonly string[]): Promise<string | undefined> {
	if (keys.length === 0) return undefined;
	const row = (await db.prepare(FIND_TWIN_SQL).get(JSON.stringify(keys), JSON.stringify(exclude))) as { session_id: string } | undefined;
	return row?.session_id;
}

/** Sessions of `sources` whose messages carry one of `keys`, with the key that matched. */
export async function sessionsWithTwinKeys(
	db: AsyncDatabase,
	keys: readonly string[],
	sources: readonly string[],
): Promise<Array<{ key: string; session_id: string; source: string }>> {
	if (keys.length === 0) return [];
	return (await db.prepare(SESSIONS_WITH_TWIN_KEYS_SQL).all(JSON.stringify(keys), JSON.stringify(sources))) as Array<{ key: string; session_id: string; source: string }>;
}

/** Whether the database holds any session of `sources`. */
export async function hasSessionsOf(db: AsyncDatabase, sources: readonly string[]): Promise<boolean> {
	return (await db.prepare("SELECT 1 AS present FROM sessions WHERE source IN (SELECT value FROM json_each(?)) LIMIT 1").get(JSON.stringify(sources))) !== undefined;
}

/** The highest message rowid, the end of a sweep. */
export async function maxMessageRowid(db: AsyncDatabase): Promise<number> {
	return ((await db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM messages").get()) as { m: number }).m;
}

/** One page of assistant messages after `after`, up to `upTo`, outside `exclude` sources. */
export async function assistantMessagesAfter(
	db: AsyncDatabase,
	after: number,
	upTo: number,
	exclude: readonly string[],
): Promise<Array<TwinKeySource & { rowid: number }>> {
	return (await db
		.prepare(
			`SELECT rowid, session_id, role, tool_calls, provider_message_id FROM messages
			  WHERE rowid > ? AND rowid <= ? AND role = 'assistant' AND source NOT IN (SELECT value FROM json_each(?))
			  ORDER BY rowid LIMIT ?`,
		)
		.all(after, upTo, JSON.stringify(exclude), PAGE)) as Array<TwinKeySource & { rowid: number }>;
}

/** Page size of `assistantMessagesAfter`: a shorter page is the last. */
export const SWEEP_PAGE = PAGE;

// ─────────────────────────── links ───────────────────────────

/**
 * `linked`: the session is stored as this link and its wire records, not as a copy.
 * `kept`: a copy stays because analysis output refers to it; the sync drops it once that output is gone.
 */
export type TwinState = "linked" | "kept";

export interface TwinRow {
	session_id: string;
	source: string;
	file_path: string;
	twin_session_id: string;
	/** The database the twin is in: a twin index's path, or '' for this database. */
	twin_index: string;
	state: TwinState;
	last_line: number;
	last_modified: number;
	linked_at: string;
}

export async function getTwin(db: AsyncDatabase, sessionId: string): Promise<TwinRow | undefined> {
	return (await db.prepare("SELECT * FROM session_twins WHERE session_id = ?").get(sessionId)) as TwinRow | undefined;
}

/** The cursor of a session stored as a link, by the file it is read from. */
export async function getTwinCursor(db: AsyncDatabase, filePath: string): Promise<{ last_line: number; last_modified: number } | undefined> {
	return (await db.prepare("SELECT last_line, last_modified FROM session_twins WHERE file_path = ? AND state = 'linked'").get(filePath)) as
		| { last_line: number; last_modified: number }
		| undefined;
}

export async function putTwin(db: AsyncDatabase, row: Omit<TwinRow, "linked_at">): Promise<void> {
	await db
		.prepare(
			`INSERT INTO session_twins (session_id, source, file_path, twin_session_id, twin_index, state, last_line, last_modified, linked_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (session_id) DO UPDATE SET
			   source = excluded.source, file_path = excluded.file_path, twin_session_id = excluded.twin_session_id,
			   twin_index = excluded.twin_index, state = excluded.state, last_line = excluded.last_line, last_modified = excluded.last_modified`,
		)
		.run(row.session_id, row.source, row.file_path, row.twin_session_id, row.twin_index, row.state, row.last_line, row.last_modified, new Date().toISOString());
}

export async function updateTwinCursor(db: AsyncDatabase, sessionId: string, lastLine: number, lastModified: number): Promise<void> {
	await db.prepare("UPDATE session_twins SET last_line = ?, last_modified = ? WHERE session_id = ?").run(lastLine, lastModified, sessionId);
}

export async function keptTwins(db: AsyncDatabase): Promise<TwinRow[]> {
	return (await db.prepare("SELECT * FROM session_twins WHERE state = 'kept'").all()) as TwinRow[];
}

export async function getSweep(db: AsyncDatabase, corpus: string): Promise<number> {
	return ((await db.prepare("SELECT last_rowid FROM twin_sweeps WHERE corpus = ?").get(corpus)) as { last_rowid: number } | undefined)?.last_rowid ?? 0;
}

export async function setSweep(db: AsyncDatabase, corpus: string, lastRowid: number): Promise<void> {
	await db
		.prepare("INSERT INTO twin_sweeps (corpus, last_rowid) VALUES (?, ?) ON CONFLICT (corpus) DO UPDATE SET last_rowid = excluded.last_rowid")
		.run(corpus, lastRowid);
}

export type DropOutcome =
	| { outcome: "absent" }
	| { outcome: "kept" | "dropped"; file_path: string; last_line: number; last_modified: number };

/**
 * Remove the stored copy of a session whose twin holds the same conversation: its
 * messages and what was derived from them (extras, events, background tasks, terms,
 * twin keys) and its row. A copy that analysis output refers to is kept, because a
 * sync never removes analysis output. Run it inside a transaction.
 */
export async function dropSessionCopy(db: AsyncDatabase, sessionId: string): Promise<DropOutcome> {
	const row = (await db.prepare("SELECT file_path, last_line, last_modified FROM sessions WHERE id = ?").get(sessionId)) as
		| { file_path: string; last_line: number; last_modified: number }
		| undefined;
	if (!row) return { outcome: "absent" };
	const analysed = await db
		.prepare(
			`SELECT 1 AS present FROM analysis_nodes WHERE session_id = ?
			 UNION ALL SELECT 1 FROM proposals WHERE session_id = ?
			 UNION ALL SELECT 1 FROM analysis_runs WHERE session_id = ?
			 LIMIT 1`,
		)
		.get(sessionId, sessionId, sessionId);
	if (analysed) return { outcome: "kept", ...row };
	const assistant = (await db
		.prepare("SELECT session_id, role, tool_calls, provider_message_id FROM messages WHERE session_id = ? AND role = 'assistant'")
		.all(sessionId)) as TwinKeySource[];
	await db
		.prepare("DELETE FROM twin_keys WHERE session_id = ? AND key IN (SELECT value FROM json_each(?))")
		.run(sessionId, JSON.stringify(twinKeysOf(assistant)));
	await removeSessionTerms(db, sessionId);
	await db.prepare("DELETE FROM message_extras WHERE message_id IN (SELECT id FROM messages WHERE session_id = ?)").run(sessionId);
	await db.prepare("DELETE FROM messages WHERE session_id = ?").run(sessionId);
	await db.prepare("DELETE FROM session_events WHERE session_id = ?").run(sessionId);
	await db.prepare("DELETE FROM background_tasks WHERE session_id = ?").run(sessionId);
	await db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
	return { outcome: "dropped", ...row };
}
