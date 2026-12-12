import { Type, type Static } from "typebox";
import { isStopword } from "./stopwords.js";

/**
 * How distinctive a term is of one session: how often the session uses it, set
 * against how many sessions use it at all.
 *
 * score = saturated term frequency × inverse session frequency
 *
 * The saturation is BM25's, with no length term: every term of one session
 * shares the session's length, so a length factor would scale the whole list and
 * move no rank. The inverse is taken over sessions, never over messages: a
 * message-level count would punish a term the session repeats across its own
 * messages, the very term that characterises it.
 *
 * The score depends on the corpus (`sessions` and each `sdf` move whenever a
 * session is added), so it is computed by a read and stored in no node.
 */

/** BM25's term-frequency saturation: past a few uses another repetition adds little. */
export const K1 = 1.2;
export const DEFAULT_KEYWORDS = 50;
export const MAX_KEYWORDS = 100;

/**
 * A letters-only term this long, seen once in one session, is a blob
 * (`exitonceuploaded`), not a word. The tokenizer splits camelCase before it
 * lowercases, so a flattened identifier no longer reaches this rule. The rule is a ranking rule and not
 * an index rule, like the stop lists, so changing it needs no rebuild. The cost:
 * a real long word that occurs once in the whole corpus is dropped too, and the
 * same word survives as soon as a second session holds it or the session uses it twice.
 */
export const LONG_SINGLETON_LENGTH = 16;
const LETTERS_ONLY = /^\p{L}[\p{L}\p{M}]*$/u;

function isLongSingleton(s: TermStat): boolean {
	return s.tf === 1 && s.sdf === 1 && s.term.length >= LONG_SINGLETON_LENGTH && LETTERS_ONLY.test(s.term);
}

/** A term of one session as the index holds it. */
export const TermStat = Type.Object({
	term: Type.String(),
	/** Occurrences in the session. */
	tf: Type.Integer({ minimum: 1 }),
	/** Sessions that contain the term, this one included. */
	sdf: Type.Integer({ minimum: 1 }),
});
export type TermStat = Static<typeof TermStat>;

export const Keyword = Type.Object({
	term: Type.String(),
	score: Type.Number(),
	tf: Type.Integer({ minimum: 1 }),
	sdf: Type.Integer({ minimum: 1 }),
});
export type Keyword = Static<typeof Keyword>;

export const RankedKeywords = Type.Object({
	keywords: Type.Array(Keyword),
	/** Terms of the session that survived the stop lists and the long-singleton rule, before the limit cut the list. */
	terms_considered: Type.Integer({ minimum: 0 }),
});
export type RankedKeywords = Static<typeof RankedKeywords>;

/**
 * The score of a term used `tf` times in a session, among `sdf` sessions of
 * `sessions`. A `sessions` below `sdf` (a count read mid-sync) is read as `sdf`.
 */
export function keywordScore(tf: number, sdf: number, sessions: number): number {
	const df = Math.max(1, sdf);
	return ((tf * (K1 + 1)) / (tf + K1)) * Math.log(1 + Math.max(sessions, df) / df);
}

/**
 * The `limit` most distinctive terms of a session, best first. Stopwords are
 * dropped here. A tie in score breaks by term, so the same index gives the same
 * list on every run.
 */
export function rankKeywords(stats: readonly TermStat[], sessions: number, limit: number): RankedKeywords {
	if (!Number.isInteger(limit) || limit < 1) throw new Error(`limit must be a positive integer, got ${limit}`);
	const considered = stats.filter((s) => !isStopword(s.term) && !isLongSingleton(s));
	const ranked: Keyword[] = considered.map((s) => ({ term: s.term, tf: s.tf, sdf: s.sdf, score: keywordScore(s.tf, s.sdf, sessions) }));
	ranked.sort((a, b) => b.score - a.score || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
	return { keywords: ranked.slice(0, Math.min(limit, MAX_KEYWORDS)), terms_considered: considered.length };
}
