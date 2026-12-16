/**
 * A session's distinctive keywords, and the index that makes them cheap to read.
 *
 * Two tables sit next to the FTS index and, like it, are derived from `messages`
 * and nothing else (DESIGN.md: they are index, not analysis nodes):
 *
 *   - `session_terms (session_id, term, tf)`: the terms of each session's user
 *     and assistant text, with how often the session uses each.
 *   - `term_sessions (term, sessions)`: how many sessions hold each term. A trigger
 *     on `session_terms` keeps it, so the count has one writer and cannot drift
 *     from the rows it counts.
 *
 * Sync appends to `session_terms` in the transaction that inserts the messages
 * ({@link indexSessionTerms}), so a session synced a moment ago already ranks, and
 * every other session's ranking already reflects it. Nothing is rebuilt and nothing
 * is refreshed. Without the counter, a term's session count is a scan of its postings
 * that grows with the corpus: 354 ms for one 870-term session at 20,000 sessions
 *. With it, one query reads the
 * session's own rows and one counter per term, whatever the corpus holds.
 *
 * Messages are append-only, so the tables only gain rows. {@link ensureTermIndex}
 * builds them from `messages` when they are missing, empty over a corpus that has
 * text, or written under other tokenizing rules (`KEYWORD_RULES_VERSION`).
 */

import { Type, type Static } from "typebox";
import type { AsyncDatabase } from "./async-db.js";
import { DEFAULT_KEYWORDS, Keyword, rankKeywords, type TermStat } from "../keywords/score.js";
import { KEYWORD_RULES_VERSION, keywordTerms } from "../keywords/tokenize.js";

// ─────────────────────────── shapes ───────────────────────────

/** The part of a message the term index reads. */
export const TermSource = Type.Object({
	session_id: Type.String(),
	role: Type.String(),
	content_text: Type.Union([Type.String(), Type.Null()]),
});
export type TermSource = Static<typeof TermSource>;

export const SessionKeywords = Type.Object({
	session_id: Type.String(),
	/** User and assistant messages with text: the messages the keywords were read from. */
	session_message_count: Type.Integer({ minimum: 0 }),
	/** Sessions in the index: the corpus this session was ranked against. */
	session_count: Type.Integer({ minimum: 0 }),
	/** Terms of the session after the stop lists and the long-singleton rule, before the limit cut the list. */
	terms_considered: Type.Integer({ minimum: 0 }),
	keywords: Type.Array(Keyword),
});
export type SessionKeywords = Static<typeof SessionKeywords>;

// ─────────────────────────── the index ───────────────────────────

/** Roles whose text a session's keywords are read from. Reasoning and tool output are not. */
const KEYWORD_ROLES = ["user", "assistant"] as const;
const ROLE_LIST = KEYWORD_ROLES.map((r) => `'${r}'`).join(", ");

const SESSION_TERMS_SQL = `CREATE TABLE session_terms (
	/* keyword rules ${KEYWORD_RULES_VERSION} */
	session_id TEXT NOT NULL,
	term TEXT NOT NULL,
	tf INTEGER NOT NULL,
	PRIMARY KEY (session_id, term)
) WITHOUT ROWID`;

const TERM_SESSIONS_SQL = `CREATE TABLE term_sessions (
	term TEXT PRIMARY KEY,
	sessions INTEGER NOT NULL
) WITHOUT ROWID`;

const SESSION_TERMS_TRIGGER_SQL = `CREATE TRIGGER session_terms_ai AFTER INSERT ON session_terms BEGIN
	INSERT INTO term_sessions (term, sessions) VALUES (NEW.term, 1)
	ON CONFLICT (term) DO UPDATE SET sessions = sessions + 1;
END`;

const normalise = (sql: string): string => sql.replace(/\s+/g, " ").trim();

/** Messages read per page when the index is built from the messages table. */
const REBUILD_PAGE = 2000;

const UPSERT_TERMS_SQL = `
	INSERT INTO session_terms (session_id, term, tf)
	SELECT ?, key, value FROM json_each(?) WHERE true
	ON CONFLICT (session_id, term) DO UPDATE SET tf = tf + excluded.tf`;

/**
 * Add the terms of `messages` to the index. Sync calls it with the messages a
 * batch inserted, in that batch's transaction, so a message is counted once: a
 * message the index already stored never reaches it. One statement per session.
 */
export async function indexSessionTerms(db: AsyncDatabase, messages: readonly TermSource[]): Promise<void> {
	const bySession = new Map<string, Map<string, number>>();
	for (const m of messages) {
		if (m.content_text === null || !(KEYWORD_ROLES as readonly string[]).includes(m.role)) continue;
		const counts = bySession.get(m.session_id) ?? new Map<string, number>();
		for (const [term, n] of keywordTerms(m.content_text)) counts.set(term, (counts.get(term) ?? 0) + n);
		bySession.set(m.session_id, counts);
	}
	if (bySession.size === 0) return;
	const upsert = db.prepare(UPSERT_TERMS_SQL);
	for (const [sessionId, counts] of bySession) {
		if (counts.size > 0) await upsert.run(sessionId, JSON.stringify(Object.fromEntries(counts)));
	}
}

/**
 * Take a session out of the index, for a session the sync removes. Each of its terms
 * counts one session fewer, and a term no session has left goes.
 */
export async function removeSessionTerms(db: AsyncDatabase, sessionId: string): Promise<void> {
	const mine = "SELECT term FROM session_terms WHERE session_id = ?";
	await db.prepare(`UPDATE term_sessions SET sessions = sessions - 1 WHERE term IN (${mine})`).run(sessionId);
	await db.prepare(`DELETE FROM term_sessions WHERE sessions <= 0 AND term IN (${mine})`).run(sessionId);
	await db.prepare("DELETE FROM session_terms WHERE session_id = ?").run(sessionId);
}

/** Build the index from every message in the table. The index is empty when this runs. */
async function rebuildTermIndex(db: AsyncDatabase): Promise<void> {
	const page = db.prepare(
		`SELECT rowid, session_id, role, content_text FROM messages
		  WHERE rowid > ? AND role IN (${ROLE_LIST}) AND content_text IS NOT NULL
		  ORDER BY rowid LIMIT ?`,
	);
	let after = 0;
	for (;;) {
		const rows = (await page.all(after, REBUILD_PAGE)) as Array<TermSource & { rowid: number }>;
		const last = rows[rows.length - 1];
		if (!last) return;
		await indexSessionTerms(db, rows);
		after = last.rowid;
	}
}

/**
 * Create the term index if it is missing, and build it when it is not usable:
 * its definition (which carries the tokenizing rules' version) differs from this
 * build's, or it is empty over messages that have text. Runs in the migration, so
 * a read-only connection never has to create anything.
 */
export async function ensureTermIndex(db: AsyncDatabase): Promise<void> {
	const stored = (name: string, type: string) =>
		db.prepare("SELECT sql FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) as Promise<{ sql: string } | undefined>;
	const [sessionTerms, termSessions, trigger] = await Promise.all([
		stored("session_terms", "table"),
		stored("term_sessions", "table"),
		stored("session_terms_ai", "trigger"),
	]);
	const current =
		sessionTerms !== undefined &&
		termSessions !== undefined &&
		trigger !== undefined &&
		normalise(sessionTerms.sql) === normalise(SESSION_TERMS_SQL) &&
		normalise(termSessions.sql) === normalise(TERM_SESSIONS_SQL) &&
		normalise(trigger.sql) === normalise(SESSION_TERMS_TRIGGER_SQL);
	if (!current) {
		await db.exec(`
			DROP TRIGGER IF EXISTS session_terms_ai;
			DROP TABLE IF EXISTS session_terms;
			DROP TABLE IF EXISTS term_sessions;
			${TERM_SESSIONS_SQL};
			${SESSION_TERMS_SQL};
			${SESSION_TERMS_TRIGGER_SQL};
		`);
		await rebuildTermIndex(db);
		return;
	}
	if (await db.prepare("SELECT 1 AS present FROM session_terms LIMIT 1").get()) return;
	const hasText = await db
		.prepare(`SELECT 1 AS present FROM messages WHERE role IN (${ROLE_LIST}) AND content_text IS NOT NULL LIMIT 1`)
		.get();
	if (hasText) await rebuildTermIndex(db);
}

// ─────────────────────────── the read ───────────────────────────

/** A session's terms with each term's session count. Exported so a test can read its query plan. */
export const SESSION_TERM_STATS_SQL = `
	SELECT t.term, t.tf, c.sessions AS sdf
	  FROM session_terms t JOIN term_sessions c ON c.term = t.term
	 WHERE t.session_id = ?`;

/** A session's terms and counters. An index written before the term index existed has no such tables; say how to fix it. */
async function readTermStats(db: AsyncDatabase, sessionId: string): Promise<TermStat[]> {
	try {
		return (await db.prepare(SESSION_TERM_STATS_SQL).all(sessionId)) as TermStat[];
	} catch (err) {
		if (err instanceof Error && /no such table: (session_terms|term_sessions)/.test(err.message)) {
			throw new Error("the index has no term index yet; run `prospect sync` to build it, then try again");
		}
		throw err;
	}
}

/**
 * The `limit` most distinctive terms of one session, ranked against every session
 * in the index as it stands now. Reads the session's own rows and one counter per
 * term, so its cost follows the session, not the corpus. Throws for a session the
 * index does not hold: an empty list would read as "this session says nothing".
 */
export async function sessionKeywords(db: AsyncDatabase, sessionId: string, limit: number = DEFAULT_KEYWORDS): Promise<SessionKeywords> {
	if (!Number.isInteger(limit) || limit < 1) throw new Error(`limit must be a positive integer, got ${limit}`);
	const known = await db.prepare("SELECT 1 AS present FROM sessions WHERE id = ?").get(sessionId);
	if (!known) throw new Error(`no session '${sessionId}' in the index (find one with \`prospect search\`)`);
	const stats = await readTermStats(db, sessionId);
	const sessions = (await db.prepare("SELECT COUNT(*) AS n FROM sessions").get()) as { n: number };
	const messages = (await db
		.prepare(`SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND role IN (${ROLE_LIST}) AND content_text IS NOT NULL`)
		.get(sessionId)) as { n: number };
	const ranked = rankKeywords(stats, sessions.n, limit);
	return {
		session_id: sessionId,
		session_message_count: messages.n,
		session_count: sessions.n,
		terms_considered: ranked.terms_considered,
		keywords: ranked.keywords,
	};
}
