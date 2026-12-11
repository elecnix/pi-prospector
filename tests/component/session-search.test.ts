/**
 * Component tests for session search: rank sessions for a keyword query, then
 * rank the matching messages inside one session. Real SQLite (temp file) over
 * hand-written synthetic text; no network, no LLM.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { tempDb, insertSession, insertMessages } from "./helpers.js";
import {
	searchSessions,
	searchWithinSession,
	SNIPPET_OPEN,
	MAX_SESSION_CANDIDATES,
} from "../../src/db/search-queries.js";

type Db = Awaited<ReturnType<typeof tempDb>>["db"];

let db: Db;
let close: () => Promise<void>;

before(async () => {
	({ db, close } = await tempDb());
	// focused: three strong, short messages about the topic.
	await insertSession(db, "focused", "/tmp/focused.jsonl", "", "pi");
	await insertMessages(db, "focused", [
		{ role: "user", text: "the retry backoff for the webhook is wrong" },
		{ role: "assistant", text: "retry backoff webhook: capped at five attempts", thinking: "backoff math looks off" },
		{ role: "user", text: "webhook retry backoff fixed" },
	]);
	// stray: one passing mention, buried in an unrelated long message.
	await insertSession(db, "stray", "/tmp/stray.jsonl", "", "claude");
	await insertMessages(db, "stray", [
		{
			role: "user",
			text:
				"please rename the settings panel and also update the colour palette across every dialog we ship, " +
				"including the onboarding screens and the empty states; by the way there is a webhook somewhere",
		},
	]);
	// long: many weak mentions, each inside a long unrelated message.
	await insertSession(db, "long", "/tmp/long.jsonl", "", "pi");
	await insertMessages(
		db,
		"long",
		Array.from({ length: 40 }, (_, i) => ({
			role: i % 2 === 0 ? "user" : "assistant",
			text:
				`step ${i}: reviewing the settings panel layout, the colour palette, dialog spacing, onboarding copy, ` +
				"empty state illustrations, keyboard focus order, and the release checklist; webhook noted in passing",
		})),
	);
	// Unrelated messages, so "webhook" is a rare term. FTS5 clamps a non-positive IDF to a
	// near-zero constant, and a corpus where every message matches would pin the ranking on that.
	await insertSession(db, "unrelated", "/tmp/unrelated.jsonl", "", "pi");
	await insertMessages(
		db,
		"unrelated",
		Array.from({ length: 200 }, (_, i) => ({ role: "user", text: `note ${i} about the release checklist and dialog spacing` })),
	);
	await db.prepare("UPDATE sessions SET project = 'alpha', name = 'Webhook retries' WHERE id = 'focused'").run();
	await db.prepare("UPDATE sessions SET project = 'beta' WHERE id IN ('stray', 'long')").run();
	await db.prepare("UPDATE sessions SET message_count = (SELECT COUNT(*) FROM messages WHERE session_id = sessions.id)").run();
});

after(async () => {
	await close();
});

describe("searchSessions", () => {
	it("ranks a session with several strong matches above a stray hit and above a long session of weak ones", async () => {
		const r = await searchSessions(db, "webhook");
		assert.equal(r.sessions[0]?.session_id, "focused");
		const ids = r.sessions.map((s) => s.session_id);
		assert.deepEqual(new Set(ids), new Set(["focused", "stray", "long"]));
		const focused = r.sessions[0]!;
		assert.equal(focused.name, "Webhook retries");
		assert.equal(focused.project, "alpha");
		assert.equal(focused.source, "pi");
		assert.equal(focused.message_count, 3);
		assert.ok(focused.score > 0, "score is -bm25, so higher is better");
		assert.match(focused.best_snippet, new RegExp(SNIPPET_OPEN));
		// Scores come back best first.
		for (let i = 1; i < r.sessions.length; i++) assert.ok(r.sessions[i - 1]!.score >= r.sessions[i]!.score);
	});

	it("scores a session by its top three messages, so volume alone cannot win", async () => {
		const r = await searchSessions(db, "webhook");
		const long = r.sessions.find((s) => s.session_id === "long")!;
		assert.equal(long.matching_messages, 40, "all 40 matches are counted");
		const top = await searchWithinSession(db, "long", "webhook", { limit: 50 });
		const topThree = top.matches.slice(0, 3).reduce((sum, m) => sum + -m.rank, 0);
		assert.ok(Math.abs(long.score - topThree) < 1e-9, "score is the sum of the top three message scores");
	});

	it("filters by source and by project", async () => {
		const claude = await searchSessions(db, "webhook", { source: "claude" });
		assert.deepEqual(claude.sessions.map((s) => s.session_id), ["stray"]);
		const alpha = await searchSessions(db, "webhook", { project: "alpha" });
		assert.deepEqual(alpha.sessions.map((s) => s.session_id), ["focused"]);
	});

	it("honours the limit and says how many sessions it left out", async () => {
		const r = await searchSessions(db, "webhook", { limit: 2 });
		assert.equal(r.sessions.length, 2);
		assert.equal(r.omitted_by_limit, 1);
	});

	it("caps the limit at 50 and rejects a non-positive one", async () => {
		await assert.rejects(searchSessions(db, "webhook", { limit: 0 }), /limit/);
		const r = await searchSessions(db, "webhook", { limit: 5000 });
		assert.equal(r.sessions.length, 3);
	});

	it("reports no truncation when every match fits the candidate cap", async () => {
		const r = await searchSessions(db, "webhook");
		assert.equal(r.candidates_truncated, false);
		assert.ok(MAX_SESSION_CANDIDATES >= 5000);
	});

	it("returns an empty list, not an error, when nothing matches", async () => {
		const r = await searchSessions(db, "zebra");
		assert.deepEqual(r.sessions, []);
	});

	it("accepts FTS5 syntax: phrase, prefix, OR, NOT, and a column filter", async () => {
		assert.equal((await searchSessions(db, '"retry backoff"')).sessions[0]?.session_id, "focused");
		assert.equal((await searchSessions(db, "backoff*")).sessions[0]?.session_id, "focused");
		const either = await searchSessions(db, "backoff OR palette");
		assert.ok(either.sessions.length >= 2);
		const not = await searchSessions(db, "webhook NOT backoff");
		assert.ok(!not.sessions.some((s) => s.session_id === "focused"));
		const thinking = await searchSessions(db, "content_thinking:backoff");
		assert.deepEqual(thinking.sessions.map((s) => s.session_id), ["focused"]);
	});

	it("rejects an empty query and a malformed one with a user-facing message", async () => {
		await assert.rejects(searchSessions(db, "   "), /empty search query/);
		await assert.rejects(searchSessions(db, '"unterminated'), /invalid search query/);
	});
});

describe("searchWithinSession", () => {
	it("returns the session's matching messages best first with highlighted snippets", async () => {
		const r = await searchWithinSession(db, "focused", "backoff");
		assert.equal(r.session_id, "focused");
		assert.equal(r.matches.length, 3);
		for (let i = 1; i < r.matches.length; i++) assert.ok(r.matches[i - 1]!.rank <= r.matches[i]!.rank);
		const m = r.matches[0]!;
		assert.ok(m.message_id.length > 0);
		assert.ok(["user", "assistant"].includes(m.role));
		assert.match(m.snippet, new RegExp(SNIPPET_OPEN));
		assert.ok(m.timestamp);
	});

	it("names the thinking column when only the reasoning matched", async () => {
		const r = await searchWithinSession(db, "focused", "content_thinking:math");
		assert.equal(r.matches.length, 1);
		assert.equal(r.matches[0]?.field, "content_thinking");
	});

	it("does not return another session's messages", async () => {
		const r = await searchWithinSession(db, "stray", "backoff");
		assert.deepEqual(r.matches, []);
	});

	it("honours the limit and says how many matches it left out", async () => {
		const r = await searchWithinSession(db, "long", "webhook", { limit: 5 });
		assert.equal(r.matches.length, 5);
		assert.equal(r.omitted_by_limit, 35);
	});

	it("rejects an unknown session id instead of returning an empty list", async () => {
		await assert.rejects(searchWithinSession(db, "nope", "webhook"), /unknown session 'nope'/);
	});

	it("rejects an empty or malformed query", async () => {
		await assert.rejects(searchWithinSession(db, "focused", ""), /empty search query/);
		await assert.rejects(searchWithinSession(db, "focused", '"x'), /invalid search query/);
	});
});

describe("searchSessions over more matches than the candidate cap", () => {
	it("flags the truncation and still ranks from the best candidates", async () => {
		const big = await tempDb();
		try {
			await insertSession(big.db, "bulk", "/tmp/bulk.jsonl", "", "pi");
			await insertSession(big.db, "sharp", "/tmp/sharp.jsonl", "", "pi");
			const insertBulk = big.db.transaction(async () => {
				const stmt = big.db.prepare(
					"INSERT INTO messages (id, session_id, source, timestamp, role, content_text) VALUES (?, 'bulk', 'pi', '2026-01-01T00:00:00Z', 'user', ?)",
				);
				for (let i = 0; i < MAX_SESSION_CANDIDATES + 50; i++) {
					await stmt.run(`bulk-${i}`, `filler words about the dashboard layout and the footer links, mention ${i}, ledger`);
				}
			});
			await insertBulk();
			await insertSession(big.db, "filler", "/tmp/filler.jsonl", "", "pi");
			const insertFiller = big.db.transaction(async () => {
				const stmt = big.db.prepare(
					"INSERT INTO messages (id, session_id, source, timestamp, role, content_text) VALUES (?, 'filler', 'pi', '2026-01-01T00:00:00Z', 'user', ?)",
				);
				for (let i = 0; i < MAX_SESSION_CANDIDATES * 2; i++) await stmt.run(`filler-${i}`, `unrelated dashboard note ${i}`);
			});
			await insertFiller();
			await insertMessages(big.db, "sharp", [
				{ role: "user", text: "ledger" },
				{ role: "assistant", text: "ledger ledger" },
				{ role: "user", text: "the ledger" },
			]);
			const r = await searchSessions(big.db, "ledger");
			assert.equal(r.candidates_truncated, true);
			assert.equal(r.sessions[0]?.session_id, "sharp", "three short exact matches score best and survives the cap");
			const bulk = r.sessions.find((s) => s.session_id === "bulk");
			assert.ok(bulk && bulk.matching_messages <= MAX_SESSION_CANDIDATES);
		} finally {
			await big.close();
		}
	});
});

describe("searchWithinSession over more matches than the read cap", () => {
	it("counts every match it left out, not only the ones it fetched", async () => {
		const big = await tempDb();
		try {
			await insertSession(big.db, "wide", "/tmp/wide.jsonl", "", "pi");
			const insertWide = big.db.transaction(async () => {
				const stmt = big.db.prepare(
					"INSERT INTO messages (id, session_id, source, timestamp, role, content_text) VALUES (?, 'wide', 'pi', '2026-01-01T00:00:00Z', 'user', ?)",
				);
				for (let i = 0; i < 600; i++) await stmt.run(`wide-${i}`, `ledger entry ${i}`);
			});
			await insertWide();
			const r = await searchWithinSession(big.db, "wide", "ledger", { limit: 50 });
			assert.equal(r.matches.length, 50);
			assert.equal(r.omitted_by_limit, 550);
		} finally {
			await big.close();
		}
	});
});
