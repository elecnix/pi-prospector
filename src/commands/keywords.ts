/**
 * `prospect keywords <session-id>`: the terms that characterise one session.
 *
 * A read over the term index (`session_terms`, `term_sessions`; see
 * `src/db/keyword-queries.ts`). Each term is scored by how often this session
 * uses it against how many sessions use it at all, so the list holds what is
 * particular to the session and leaves out what every session says. The ranking
 * is against the corpus as it is now: a session synced a moment ago is in it, and
 * the answer for every other session moves with it. Writes nothing, calls no model.
 */

import { Type, type Static } from "typebox";
import type { ExtensionCommandContext } from "../pi-stubs.js";
import type { AsyncDatabase } from "../db/async-db.js";
import { withReadOnlyIndex } from "../db/read-only.js";
import { sessionKeywords, type SessionKeywords } from "../db/keyword-queries.js";
import { DEFAULT_KEYWORDS, MAX_KEYWORDS } from "../keywords/score.js";

// ─────────────────────────── arguments ───────────────────────────

/** Parsed `prospect keywords` arguments. */
export const KeywordsQuery = Type.Object({ sessionId: Type.String(), limit: Type.Integer({ minimum: 1 }) });
export type KeywordsQuery = Static<typeof KeywordsQuery>;

/** The usage line for `prospect keywords`. */
export function keywordsUsage(): string {
	return `Usage: prospect keywords <session-id> [--limit <n>]   (default ${DEFAULT_KEYWORDS}, at most ${MAX_KEYWORDS})`;
}

/** Parse `prospect keywords` arguments. Throws an Error with a user-facing message on malformed input. */
export function parseKeywordsArgs(args: string): KeywordsQuery {
	const toks = (args ?? "").trim().split(/\s+/).filter((t) => t.length > 0);
	let limit = DEFAULT_KEYWORDS;
	const ids: string[] = [];
	for (let i = 0; i < toks.length; i++) {
		const tok = toks[i]!;
		if (tok === "--limit") {
			const value = toks[++i];
			const n = Number(value);
			if (value === undefined || !Number.isInteger(n) || n <= 0) throw new Error("--limit needs a positive integer");
			limit = n;
		} else if (tok.startsWith("--")) {
			throw new Error(`unknown flag ${tok}\n${keywordsUsage()}`);
		} else {
			ids.push(tok);
		}
	}
	if (ids.length !== 1) throw new Error(`a single session id is required\n${keywordsUsage()}`);
	return { sessionId: ids[0]!, limit };
}

// ─────────────────────────── rendering ───────────────────────────

/** Render the keywords as readable text. Pure over its argument. */
export function renderKeywords(report: SessionKeywords): string {
	const { keywords } = report;
	if (keywords.length === 0) {
		return `Session ${report.session_id} has no keywords yet: it holds ${report.session_message_count} user or assistant message(s) with text.`;
	}
	const width = Math.max(...keywords.map((k) => k.term.length));
	const lines = [
		`Keywords of session ${report.session_id}: top ${keywords.length} of ${report.terms_considered} terms, ` +
			`from ${report.session_message_count} message(s), ranked against ${report.session_count} session(s):`,
	];
	keywords.forEach((k, i) => {
		const sessions = k.sdf === 1 ? "only this session" : `${k.sdf} sessions`;
		lines.push(`  ${String(i + 1).padStart(3)}. ${k.term.padEnd(width)}  score ${k.score.toFixed(2).padStart(6)} · used ${k.tf}× · ${sessions}`);
	});
	lines.push("", `Walk further: prospect show --session ${report.session_id} · prospect search <term>`);
	return lines.join("\n");
}

/** The shared core of `prospect keywords` for the slash command and any other surface. */
export async function readKeywords(db: AsyncDatabase, q: KeywordsQuery): Promise<{ text: string; report: SessionKeywords }> {
	const report = await sessionKeywords(db, q.sessionId, q.limit);
	return { text: renderKeywords(report), report };
}

// ─────────────────────────── command surface ───────────────────────────

/** `/prospect-keywords`: the most distinctive keywords of one session. */
export async function prospectKeywords(rawArgs: string, ctx: ExtensionCommandContext): Promise<void> {
	try {
		const q = parseKeywordsArgs(rawArgs ?? "");
		const { text } = await withReadOnlyIndex((db) => readKeywords(db, q));
		console.log(text);
	} catch (err) {
		ctx.ui.notify(`prospect keywords: ${err instanceof Error ? err.message : String(err)}`, "error");
	}
}
