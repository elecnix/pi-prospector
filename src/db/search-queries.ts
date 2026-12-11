/**
 * Content and pattern search over the indexed corpus (issue #194).
 *
 * Two FTS5 indexes back the search surface, both maintained by triggers at
 * write time so no reindex step exists or is needed:
 *
 *   - `messages_fts` — the session corpus: user and assistant message text and
 *     the assistant's private reasoning (external content over `messages`).
 *   - `proposals_fts` — the proposal store: title, summary, detail, evidence
 *     (external content over `proposals`).
 *
 * The query is honest FTS5 MATCH syntax passed through verbatim — quoted
 * phrases, implicit AND across terms, OR/NOT, NEAR, column filters
 * (`title:foo`), and prefix terms (`term*`). A malformed query is an Error
 * with a user-facing message, never a silent empty result: an empty result
 * reads as "the corpus does not contain this", which is a different claim.
 *
 * Ranking is bm25 (lower is better), merged across both record kinds so one
 * result list answers "where does this appear in my corpus at all".
 */

import { Type, type Static } from "typebox";
import type { AsyncDatabase } from "./async-db.js";

/** Snippet highlight markers wrapped around each matched term. */
export const SNIPPET_OPEN = "⟦";
export const SNIPPET_CLOSE = "⟧";

/** Which record kinds a search covers. Default is both. */
export type SearchKind = "all" | "messages" | "proposals";

/** One matched message in the session corpus. */
export interface MessageSearchHit {
	kind: "message";
	message_id: string;
	session_id: string;
	role: string;
	source: string;
	/** bm25 rank, lower is better. */
	rank: number;
	/** Excerpt of the matching column with SNIPPET_OPEN/CLOSE around matches. */
	snippet: string;
	/** Which indexed column the snippet came from. */
	field: "content_text" | "content_thinking";
}

/** One matched proposal in the proposal store. */
export interface ProposalSearchHit {
	kind: "proposal";
	proposal_id: string;
	session_id: string;
	title: string;
	severity: string;
	status: string;
	analyzer_id: string | null;
	/** bm25 rank, lower is better. */
	rank: number;
	snippet: string;
	field: "title" | "summary" | "detail" | "evidence";
}

export type SearchHit = MessageSearchHit | ProposalSearchHit;

export interface SearchResult {
	query: string;
	hits: SearchHit[];
	/** Hits of each kind before the merged limit was applied. */
	message_matches: number;
	proposal_matches: number;
	/** Hits dropped by the limit. */
	omitted_by_limit: number;
}

export interface SearchOptions {
	kind?: SearchKind;
	limit?: number;
	/** Filter both record kinds by the harness source of their session (`pi` | `claude` | `codex` | `opencode` | `cline`). */
	source?: string;
}

/** Hard cap on hits fetched per kind before merging — the read path is bounded. */
const MAX_PER_KIND = 500;

interface FtsMessageRow {
	message_id: string;
	session_id: string;
	role: string;
	source: string;
	rank: number;
	text_snippet: string | null;
	thinking_snippet: string | null;
}

interface FtsProposalRow {
	proposal_id: string;
	session_id: string;
	title: string;
	severity: string;
	status: string;
	analyzer_id: string | null;
	rank: number;
	title_snippet: string | null;
	summary_snippet: string | null;
	detail_snippet: string | null;
	evidence_snippet: string | null;
}

const hasMark = (s: string | null): s is string => s !== null && s.includes(SNIPPET_OPEN);

/**
 * Run the corpus search. Throws an Error with a user-facing message when the
 * query is empty or not valid FTS5 MATCH syntax.
 */
export async function searchCorpus(db: AsyncDatabase, query: string, opts: SearchOptions = {}): Promise<SearchResult> {
	const q = query.trim();
	if (q.length === 0) {
		throw new Error("empty search query (FTS5 MATCH syntax: terms, \"quoted phrases\", a*, AND/OR/NOT, NEAR, column:term)");
	}
	const kind = opts.kind ?? "all";
	const limit = opts.limit ?? 50;
	const wantMessages = kind !== "proposals";
	const wantProposals = kind !== "messages";

	const messageHits: MessageSearchHit[] = [];
	let messageMatches = 0;
	if (wantMessages) {
		const sourceClause = opts.source ? " AND m.source = ?" : "";
		const params: (string | number)[] = opts.source ? [q, opts.source, MAX_PER_KIND] : [q, MAX_PER_KIND];
		let rows: FtsMessageRow[];
		try {
			rows = (await db
				.prepare(
					`SELECT m.id AS message_id, m.session_id, m.role, m.source,
						bm25(messages_fts) AS rank,
						snippet(messages_fts, 0, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', ' … ', 16) AS text_snippet,
						snippet(messages_fts, 1, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', ' … ', 16) AS thinking_snippet
					FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
					WHERE messages_fts MATCH ?${sourceClause}
					ORDER BY rank LIMIT ?`,
				)
				.all(...params)) as FtsMessageRow[];
		} catch (err) {
			throw wrapFtsError(err, q);
		}
		messageMatches = rows.length;
		for (const r of rows) {
			if (hasMark(r.text_snippet)) {
				messageHits.push({ ...hit(r), snippet: r.text_snippet, field: "content_text" });
			} else if (hasMark(r.thinking_snippet)) {
				messageHits.push({ ...hit(r), snippet: r.thinking_snippet, field: "content_thinking" });
			} else {
				// No column carried a marker (possible with certain phrase/NEAR
				// queries); fall back to the text column's excerpt rather than
				// rendering a snippet with no visible match.
				messageHits.push({ ...hit(r), snippet: r.text_snippet ?? "", field: "content_text" });
			}
		}
	}

	const proposalHits: ProposalSearchHit[] = [];
	let proposalMatches = 0;
	if (wantProposals) {
		const sourceClause = opts.source ? " AND s.source = ?" : "";
		const join = opts.source ? " JOIN sessions s ON s.id = p.session_id" : "";
		const params: (string | number)[] = opts.source ? [q, opts.source, MAX_PER_KIND] : [q, MAX_PER_KIND];
		let rows: FtsProposalRow[];
		try {
			rows = (await db
				.prepare(
					`SELECT p.id AS proposal_id, p.session_id, p.title, p.severity, p.status, p.analyzer_id,
						bm25(proposals_fts) AS rank,
						snippet(proposals_fts, 0, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', ' … ', 16) AS title_snippet,
						snippet(proposals_fts, 1, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', ' … ', 16) AS summary_snippet,
						snippet(proposals_fts, 2, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', ' … ', 16) AS detail_snippet,
						snippet(proposals_fts, 3, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', ' … ', 16) AS evidence_snippet
					FROM proposals_fts JOIN proposals p ON p.rowid = proposals_fts.rowid${join}
					WHERE proposals_fts MATCH ?${sourceClause}
					ORDER BY rank LIMIT ?`,
				)
				.all(...params)) as FtsProposalRow[];
		} catch (err) {
			throw wrapFtsError(err, q);
		}
		proposalMatches = rows.length;
		const fields = ["title", "summary", "detail", "evidence"] as const;
		for (const r of rows) {
			const snippets = [r.title_snippet, r.summary_snippet, r.detail_snippet, r.evidence_snippet];
			const idx = snippets.findIndex(hasMark);
			const picked = idx >= 0 ? idx : 0;
			proposalHits.push({
				kind: "proposal",
				proposal_id: r.proposal_id,
				session_id: r.session_id,
				title: r.title,
				severity: r.severity,
				status: r.status,
				analyzer_id: r.analyzer_id,
				rank: r.rank,
				snippet: snippets[picked] ?? r.title,
				field: fields[picked]!,
			});
		}
	}

	// One merged list, best bm25 first; ties break by kind then id so the
	// ordering is deterministic across runs.
	const merged: SearchHit[] = [...messageHits, ...proposalHits].sort(
		(a, b) => a.rank - b.rank || a.kind.localeCompare(b.kind) || idOf(a).localeCompare(idOf(b)),
	);
	const omitted = merged.length > limit ? merged.length - limit : 0;

	return {
		query: q,
		hits: merged.slice(0, limit),
		message_matches: messageMatches,
		proposal_matches: proposalMatches,
		omitted_by_limit: omitted,
	};
}

function idOf(h: SearchHit): string {
	return h.kind === "message" ? h.message_id : h.proposal_id;
}

function hit(r: FtsMessageRow): Omit<MessageSearchHit, "snippet" | "field"> {
	return {
		kind: "message",
		message_id: r.message_id,
		session_id: r.session_id,
		role: r.role,
		source: r.source,
		rank: r.rank,
	};
}

/**
 * Re-throw a SQLite error from a MATCH evaluation as a user-facing message
 * with the supported syntax. Anything that is not a query-syntax problem is
 * rethrown untouched — a real database failure must stay loud and specific.
 */
function wrapFtsError(err: unknown, query: string): Error {
	if (err instanceof Error && (/fts5|syntax error|unterminated string|no such column/i.test(err.message))) {
		return new Error(
			`invalid search query "${query}": ${err.message}. ` +
				"FTS5 MATCH syntax: terms (implicit AND), \"quoted phrase\", prefix term* , OR / NOT / AND, NEAR(a b, n), column:term (messages: content_text, content_thinking; proposals: title, summary, detail, evidence).",
		);
	}
	throw err;
}

// ───────────────────────── session search ─────────────────────────
//
// Two reads over `messages_fts` for an agent that wants the right session
// first and the right messages second. No new table or index: a session's
// score is computed from its messages' bm25 scores at query time, so an
// append-only session needs no reindex.

/** Candidate messages scored per query. A query matching more keeps the best-scoring ones. */
export const MAX_SESSION_CANDIDATES = 5000;
/** Messages a session's score sums, best first. A long session cannot win by volume. */
export const SESSION_SCORE_MESSAGES = 3;
/** Rows returned by one session search call, at most. */
export const MAX_SESSION_SEARCH_LIMIT = 50;
const DEFAULT_SESSION_SEARCH_LIMIT = 10;
const SESSION_SNIPPET_TOKENS = 32;

export const SessionHit = Type.Object({
	session_id: Type.String(),
	source: Type.String(),
	project: Type.String(),
	name: Type.Union([Type.String(), Type.Null()]),
	started_at: Type.Union([Type.String(), Type.Null()]),
	message_count: Type.Number(),
	/** Sum of the session's top three message scores (score = -bm25, higher is better). */
	score: Type.Number(),
	/** Matching messages among the scored candidates. */
	matching_messages: Type.Number(),
	best_message_id: Type.String(),
	best_snippet: Type.String(),
});
export type SessionHit = Static<typeof SessionHit>;

export const SessionSearchResult = Type.Object({
	query: Type.String(),
	sessions: Type.Array(SessionHit),
	omitted_by_limit: Type.Number(),
	/** True when more messages matched than the candidate cap, so counts and scores cover the best ones only. */
	candidates_truncated: Type.Boolean(),
});
export type SessionSearchResult = Static<typeof SessionSearchResult>;

export const SessionSearchOptions = Type.Object({
	limit: Type.Optional(Type.Number()),
	source: Type.Optional(Type.String()),
	project: Type.Optional(Type.String()),
});
export type SessionSearchOptions = Static<typeof SessionSearchOptions>;

export const SessionMessageMatch = Type.Object({
	message_id: Type.String(),
	role: Type.String(),
	timestamp: Type.Union([Type.String(), Type.Null()]),
	/** bm25 rank, lower is better. */
	rank: Type.Number(),
	snippet: Type.String(),
	field: Type.Union([Type.Literal("content_text"), Type.Literal("content_thinking")]),
});
export type SessionMessageMatch = Static<typeof SessionMessageMatch>;

export const WithinSessionResult = Type.Object({
	query: Type.String(),
	session_id: Type.String(),
	matches: Type.Array(SessionMessageMatch),
	omitted_by_limit: Type.Number(),
});
export type WithinSessionResult = Static<typeof WithinSessionResult>;

export const WithinSessionOptions = Type.Object({ limit: Type.Optional(Type.Number()) });
export type WithinSessionOptions = Static<typeof WithinSessionOptions>;

function requireQuery(query: string): string {
	const q = query.trim();
	if (q.length === 0) {
		throw new Error("empty search query (FTS5 MATCH syntax: terms, \"quoted phrases\", a*, AND/OR/NOT, NEAR, column:term)");
	}
	return q;
}

/** A positive integer, capped at {@link MAX_SESSION_SEARCH_LIMIT}; the default when absent. */
function sessionSearchLimit(limit: number | undefined): number {
	if (limit === undefined) return DEFAULT_SESSION_SEARCH_LIMIT;
	if (!Number.isInteger(limit) || limit <= 0) throw new Error("limit must be a positive integer");
	return Math.min(limit, MAX_SESSION_SEARCH_LIMIT);
}

interface SessionAggregateRow {
	session_id: string;
	source: string;
	project: string;
	name: string | null;
	started_at: string | null;
	message_count: number;
	score: number;
	matching_messages: number;
	best_message_id: string;
	truncated: number;
}

interface SnippetRow {
	message_id: string;
	text_snippet: string | null;
	thinking_snippet: string | null;
}

/**
 * Rank sessions for a keyword query. Each matching message scores -bm25; a
 * session's score is the sum of its best {@link SESSION_SCORE_MESSAGES}
 * message scores. Throws an Error with a user-facing message when the query
 * is empty or not valid FTS5 MATCH syntax.
 */
export async function searchSessions(db: AsyncDatabase, query: string, opts: SessionSearchOptions = {}): Promise<SessionSearchResult> {
	const q = requireQuery(query);
	const limit = sessionSearchLimit(opts.limit);
	const filters = [opts.source !== undefined ? "AND s.source = ?" : "", opts.project !== undefined ? "AND s.project = ?" : ""].join(" ");
	const params: (string | number)[] = [q];
	if (opts.source !== undefined) params.push(opts.source);
	if (opts.project !== undefined) params.push(opts.project);
	// bm25() is only valid inside the FTS query itself, so the CTE computing it
	// is MATERIALIZED: SQLite may not flatten it into the window query.
	const sql = `
		WITH hits AS MATERIALIZED (
			SELECT m.session_id AS session_id, m.id AS message_id, -bm25(messages_fts) AS score
			FROM messages_fts
			JOIN messages m ON m.rowid = messages_fts.rowid
			JOIN sessions s ON s.id = m.session_id
			WHERE messages_fts MATCH ? ${filters}
			ORDER BY score DESC, m.id
			LIMIT ${MAX_SESSION_CANDIDATES + 1}
		),
		capped AS (
			SELECT session_id, message_id, score,
				ROW_NUMBER() OVER (ORDER BY score DESC, message_id) AS overall
			FROM hits
		),
		ranked AS (
			SELECT session_id, message_id, score,
				ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY score DESC, message_id) AS rn,
				COUNT(*) OVER (PARTITION BY session_id) AS matching
			FROM capped WHERE overall <= ${MAX_SESSION_CANDIDATES}
		)
		SELECT s.id AS session_id, s.source, s.project, s.name, s.started_at, s.message_count,
			SUM(r.score) AS score,
			MAX(r.matching) AS matching_messages,
			MAX(CASE WHEN r.rn = 1 THEN r.message_id END) AS best_message_id,
			(SELECT COUNT(*) FROM hits) > ${MAX_SESSION_CANDIDATES} AS truncated
		FROM ranked r JOIN sessions s ON s.id = r.session_id
		WHERE r.rn <= ${SESSION_SCORE_MESSAGES}
		GROUP BY s.id
		ORDER BY score DESC, s.id`;
	let rows: SessionAggregateRow[];
	try {
		rows = (await db.prepare(sql).all(...params)) as SessionAggregateRow[];
	} catch (err) {
		throw wrapFtsError(err, q);
	}

	const shown = rows.slice(0, limit);
	const snippets = await bestSnippets(db, q, shown.map((r) => r.best_message_id));
	return {
		query: q,
		sessions: shown.map((r) => ({
			session_id: r.session_id,
			source: r.source,
			project: r.project,
			name: r.name,
			started_at: r.started_at,
			message_count: r.message_count,
			score: r.score,
			matching_messages: r.matching_messages,
			best_message_id: r.best_message_id,
			best_snippet: snippets.get(r.best_message_id) ?? "",
		})),
		omitted_by_limit: Math.max(0, rows.length - limit),
		candidates_truncated: rows.some((r) => r.truncated === 1),
	};
}

/** Highlighted excerpt for each of the given messages, keyed by message id. */
async function bestSnippets(db: AsyncDatabase, query: string, messageIds: string[]): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	if (messageIds.length === 0) return out;
	const marks = messageIds.map(() => "?").join(", ");
	let rows: SnippetRow[];
	try {
		rows = (await db
			.prepare(
				`SELECT m.id AS message_id,
					snippet(messages_fts, 0, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', ' … ', ${SESSION_SNIPPET_TOKENS}) AS text_snippet,
					snippet(messages_fts, 1, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', ' … ', ${SESSION_SNIPPET_TOKENS}) AS thinking_snippet
				FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
				WHERE messages_fts MATCH ? AND m.id IN (${marks})`,
			)
			.all(query, ...messageIds)) as SnippetRow[];
	} catch (err) {
		throw wrapFtsError(err, query);
	}
	for (const r of rows) out.set(r.message_id, pickSnippet(r));
	return out;
}

/** The excerpt that carries a match marker, text first; the text excerpt when neither does. */
function pickSnippet(r: SnippetRow): string {
	if (hasMark(r.text_snippet)) return r.text_snippet;
	if (hasMark(r.thinking_snippet)) return r.thinking_snippet;
	return r.text_snippet ?? "";
}

interface WithinSessionRow extends SnippetRow {
	role: string;
	timestamp: string | null;
	rank: number;
}

/**
 * The messages of one session that match a keyword query, best bm25 first.
 * Corpus-wide bm25 statistics still apply. An unknown session id is an error,
 * because an empty list would read as "this session does not mention it".
 */
export async function searchWithinSession(
	db: AsyncDatabase,
	sessionId: string,
	query: string,
	opts: WithinSessionOptions = {},
): Promise<WithinSessionResult> {
	const q = requireQuery(query);
	const limit = sessionSearchLimit(opts.limit);
	const known = await db.prepare("SELECT 1 AS found FROM sessions WHERE id = ?").get(sessionId);
	if (known === undefined) throw new Error(`unknown session '${sessionId}' (take a session_id from a search_sessions result)`);
	let rows: WithinSessionRow[];
	let total: number;
	try {
		// The fetch below is capped, so the true match count comes from its own query.
		const counted = (await db
			.prepare("SELECT COUNT(*) AS total FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ? AND m.session_id = ?")
			.get(q, sessionId)) as { total: number };
		total = counted.total;
		rows = (await db
			.prepare(
				`SELECT m.id AS message_id, m.role, m.timestamp, bm25(messages_fts) AS rank,
					snippet(messages_fts, 0, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', ' … ', ${SESSION_SNIPPET_TOKENS}) AS text_snippet,
					snippet(messages_fts, 1, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', ' … ', ${SESSION_SNIPPET_TOKENS}) AS thinking_snippet
				FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
				WHERE messages_fts MATCH ? AND m.session_id = ?
				ORDER BY rank, m.id LIMIT ?`,
			)
			.all(q, sessionId, MAX_PER_KIND)) as WithinSessionRow[];
	} catch (err) {
		throw wrapFtsError(err, q);
	}
	const matches = rows.map((r): SessionMessageMatch => {
		const thinkingOnly = !hasMark(r.text_snippet) && hasMark(r.thinking_snippet);
		return {
			message_id: r.message_id,
			role: r.role,
			timestamp: r.timestamp,
			rank: r.rank,
			snippet: pickSnippet(r),
			field: thinkingOnly ? "content_thinking" : "content_text",
		};
	});
	return { query: q, session_id: sessionId, matches: matches.slice(0, limit), omitted_by_limit: Math.max(0, total - limit) };
}
