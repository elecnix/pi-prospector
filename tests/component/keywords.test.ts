/**
 * Component tests for a session's distinctive keywords (`prospect keywords`).
 *
 * Real SQLite (temp file), hand-written synthetic session text, no network and
 * no model. They prove the ranking (a term only this session uses comes first, a
 * term every session uses comes last, the count of sessions beats the count of
 * messages), the limit and its cap, the stop lists in both languages, and the
 * property the index exists for: a session synced after a query changes the next
 * answer, with no rebuild and no refresh step in between.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { insertSession, insertMessages, makeTempRoot, messageLine, piSessionFileName, sessionHeaderLine, tempDb, writeJsonl } from "./helpers.js";
import { sessionKeywords, SESSION_TERM_STATS_SQL } from "../../src/db/keyword-queries.js";
import { migrate } from "../../src/db/schema.js";
import { runSync } from "../../src/sync/index.js";
import { PiFileSource } from "../../src/sync/sources/pi/index.js";
import { MAX_KEYWORDS } from "../../src/keywords/score.js";
import { KEYWORD_RULES_VERSION } from "../../src/keywords/tokenize.js";

type Db = Awaited<ReturnType<typeof tempDb>>["db"];

async function session(db: Db, id: string, texts: string[]): Promise<void> {
	await insertSession(db, id);
	await insertMessages(db, id, texts.map((text, i) => ({ role: i % 2 === 0 ? "user" : "assistant", text })));
}

const termsOf = async (db: Db, id: string, limit?: number): Promise<string[]> => (await sessionKeywords(db, id, limit)).keywords.map((k) => k.term);

describe("sessionKeywords: ranking", () => {
	it("ranks a term only this session uses first, and leaves it out of every other session", async () => {
		const { db, close } = await tempDb();
		try {
			await session(db, "sa", ["zookeeper quorum broke again", "restart the zookeeper ensemble", "deploy the service"]);
			await session(db, "sb", ["deploy the service to staging", "kafka consumer lag"]);
			await session(db, "sc", ["deploy the service to production", "kafka producer retries"]);
			assert.equal((await termsOf(db, "sa"))[0], "zookeeper");
			assert.ok(!(await termsOf(db, "sb")).includes("zookeeper"));
			assert.ok(!(await termsOf(db, "sc")).includes("zookeeper"));
		} finally {
			await close();
		}
	});

	it("ranks a term every session uses last", async () => {
		const { db, close } = await tempDb();
		try {
			await session(db, "sa", ["deploy zookeeper quorum", "deploy zookeeper again"]);
			await session(db, "sb", ["deploy kafka lag"]);
			await session(db, "sc", ["deploy cassandra repair"]);
			const result = await sessionKeywords(db, "sa");
			const last = result.keywords[result.keywords.length - 1]!;
			assert.equal(last.term, "deploy");
			assert.equal(last.sdf, 3);
			assert.equal(last.tf, 2);
		} finally {
			await close();
		}
	});

	it("counts sessions, not messages: a term repeated across one session's messages still ranks above a term in many sessions", async () => {
		const { db, close } = await tempDb();
		try {
			// `zookeeper` is in each of sa's 30 messages (30 messages, 1 session). `cluster` is 30 times in one
			// message of sa and once in a message of nine other sessions (10 messages, 10 sessions). A count of
			// messages calls `cluster` the rarer term; a count of sessions calls `zookeeper` the rarer one.
			const zoo = Array.from({ length: 30 }, (_, i) => `zookeeper note ${i}`);
			zoo[0] = `${zoo[0]} ${"cluster ".repeat(30)}`;
			await session(db, "sa", zoo);
			for (let i = 0; i < 9; i++) await session(db, `other${i}`, [`cluster elsewhere${i}`]);
			const result = await sessionKeywords(db, "sa");
			const rank = (term: string) => result.keywords.findIndex((k) => k.term === term);
			const zookeeper = result.keywords[rank("zookeeper")]!;
			const cluster = result.keywords[rank("cluster")]!;
			assert.deepEqual([zookeeper.tf, zookeeper.sdf], [30, 1]);
			assert.deepEqual([cluster.tf, cluster.sdf], [30, 10]);
			assert.ok(rank("zookeeper") < rank("cluster"));
		} finally {
			await close();
		}
	});

	it("reports the session's message count and the number of sessions it was ranked against", async () => {
		const { db, close } = await tempDb();
		try {
			await session(db, "sa", ["alpha beta", "gamma delta", "epsilon"]);
			await session(db, "sb", ["alpha"]);
			const result = await sessionKeywords(db, "sa");
			assert.equal(result.session_id, "sa");
			assert.equal(result.session_message_count, 3);
			assert.equal(result.session_count, 2);
		} finally {
			await close();
		}
	});

	it("reads user and assistant text only, never reasoning or a tool result", async () => {
		const { db, close } = await tempDb();
		try {
			await insertSession(db, "sa");
			await insertMessages(db, "sa", [
				{ role: "user", text: "visible request" },
				{ role: "assistant", text: "visible answer", thinking: "secretthought" },
				{ role: "toolResult", text: "pastedoutput" },
			]);
			const terms = await termsOf(db, "sa");
			assert.deepEqual([...terms].sort(), ["answer", "request", "visible"]);
		} finally {
			await close();
		}
	});
});

describe("sessionKeywords: stop lists, limit, ties, errors", () => {
	it("drops French and English function words and keeps the French content words", async () => {
		const { db, close } = await tempDb();
		try {
			await session(db, "sa", ["pour avec dans cette session, la frustration du lexique est très élevée", "the lexique and the frustration with that"]);
			const terms = await termsOf(db, "sa");
			for (const stop of ["pour", "avec", "dans", "cette", "tres", "the", "and", "with", "that"]) assert.ok(!terms.includes(stop), `${stop} is a stopword`);
			for (const word of ["frustration", "lexique", "elevee"]) assert.ok(terms.includes(word), `${word} is a keyword`);
		} finally {
			await close();
		}
	});

	it("returns 50 terms by default, honours a smaller limit, and caps a larger one at 100", async () => {
		const { db, close } = await tempDb();
		try {
			const words = Array.from({ length: 150 }, (_, i) => `term${String(i).padStart(3, "0")}`);
			await session(db, "sa", [words.join(" ")]);
			const byDefault = await sessionKeywords(db, "sa");
			assert.equal(byDefault.keywords.length, 50);
			assert.equal(byDefault.terms_considered, 150);
			assert.equal((await termsOf(db, "sa", 5)).length, 5);
			assert.equal((await termsOf(db, "sa", 1000)).length, MAX_KEYWORDS);
			await assert.rejects(() => sessionKeywords(db, "sa", 0), /limit/);
		} finally {
			await close();
		}
	});

	it("breaks ties by term and gives the same list on every call", async () => {
		const { db, close } = await tempDb();
		try {
			await session(db, "sa", ["zulu yankee xray walrus victor"]);
			const first = await termsOf(db, "sa");
			assert.deepEqual(first, ["victor", "walrus", "xray", "yankee", "zulu"]);
			assert.deepEqual(await termsOf(db, "sa"), first);
		} finally {
			await close();
		}
	});

	it("is an error for a session the index does not hold, not an empty list", async () => {
		const { db, close } = await tempDb();
		try {
			await assert.rejects(() => sessionKeywords(db, "missing"), /no session 'missing'/);
		} finally {
			await close();
		}
	});

	it("is an empty list for a session that has no user or assistant text yet", async () => {
		const { db, close } = await tempDb();
		try {
			await insertSession(db, "sa");
			const result = await sessionKeywords(db, "sa");
			assert.deepEqual(result.keywords, []);
			assert.equal(result.session_message_count, 0);
		} finally {
			await close();
		}
	});
});

describe("sessionKeywords: incremental after sync", () => {
	function writeSession(dir: string, id: string, lines: string[], at = "2026-08-19T01:02:20Z"): string {
		const file = piSessionFileName(id);
		writeJsonl(dir, file, [sessionHeaderLine(id), ...lines.map((text, i) => messageLine(id, i + 1, i % 2 === 0 ? "user" : "assistant", text, at))]);
		return path.join(dir, file);
	}

	it("lowers a rare term's score once a newly synced session also uses it, and ranks the new session with no extra step", async () => {
		const { db, close } = await tempDb();
		const fx = makeTempRoot("prospect-keywords-");
		const dir = path.join(fx.root, "--Users-test--proj");
		try {
			writeSession(dir, "aaaa0001-bbbb-4ccc-8ddd-eeeeeeeeeeee", ["zookeeper quorum failed", "restarting zookeeper now"]);
			writeSession(dir, "aaaa0002-bbbb-4ccc-8ddd-eeeeeeeeeeee", ["kafka consumer lag", "tuning kafka partitions"]);
			assert.deepEqual((await runSync(db, [new PiFileSource(fx.root)])).errors, []);

			const A = "aaaa0001-bbbb-4ccc-8ddd-eeeeeeeeeeee";
			const before = (await sessionKeywords(db, A)).keywords.find((k) => k.term === "zookeeper")!;
			assert.equal(before.sdf, 1);

			writeSession(dir, "aaaa0003-bbbb-4ccc-8ddd-eeeeeeeeeeee", ["zookeeper migration plan", "cassandra repair schedule", "cassandra repair done"]);
			assert.deepEqual((await runSync(db, [new PiFileSource(fx.root)])).errors, []);

			const after = (await sessionKeywords(db, A)).keywords.find((k) => k.term === "zookeeper")!;
			assert.equal(after.sdf, 2);
			assert.ok(after.score < before.score, `${after.score} should be below ${before.score}`);

			const fresh = await sessionKeywords(db, "aaaa0003-bbbb-4ccc-8ddd-eeeeeeeeeeee");
			assert.equal(fresh.keywords[0]!.term, "cassandra");
			assert.equal(fresh.keywords[0]!.tf, 2);
			assert.equal(fresh.session_count, 3);
		} finally {
			await close();
			fx.cleanup();
		}
	});

	it("adds the terms of messages appended to a session already indexed, and leaves the others alone", async () => {
		const { db, close } = await tempDb();
		const fx = makeTempRoot("prospect-keywords-");
		const dir = path.join(fx.root, "--Users-test--proj");
		const A = "aaaa0001-bbbb-4ccc-8ddd-eeeeeeeeeeee";
		try {
			const file = writeSession(dir, A, ["zookeeper quorum failed"]);
			await runSync(db, [new PiFileSource(fx.root)]);
			const before = await sessionKeywords(db, A);
			assert.equal(before.keywords.find((k) => k.term === "zookeeper")!.tf, 1);

			fs.appendFileSync(file, messageLine(A, 2, "assistant", "zookeeper ensemble restarted, newfinding confirmed newfinding", "2026-08-19T01:05:00Z") + "\n");
			await runSync(db, [new PiFileSource(fx.root)]);
			const after = await sessionKeywords(db, A);
			assert.equal(after.keywords.find((k) => k.term === "zookeeper")!.tf, 2);
			assert.equal(after.keywords.find((k) => k.term === "newfinding")!.tf, 2);
			assert.equal(after.keywords.find((k) => k.term === "quorum")!.tf, 1);
		} finally {
			await close();
			fx.cleanup();
		}
	});

	it("does not count a message twice when the file is read again", async () => {
		const { db, close } = await tempDb();
		const fx = makeTempRoot("prospect-keywords-");
		const dir = path.join(fx.root, "--Users-test--proj");
		const A = "aaaa0001-bbbb-4ccc-8ddd-eeeeeeeeeeee";
		try {
			writeSession(dir, A, ["zookeeper quorum failed"]);
			await runSync(db, [new PiFileSource(fx.root)]);
			await runSync(db, [new PiFileSource(fx.root)], { reread: true });
			const zookeeper = (await sessionKeywords(db, A)).keywords.find((k) => k.term === "zookeeper")!;
			assert.deepEqual([zookeeper.tf, zookeeper.sdf], [1, 1]);
		} finally {
			await close();
			fx.cleanup();
		}
	});
});

describe("term index: migration", () => {
	const raw = async (db: Db, id: string, text: string, n: number): Promise<void> => {
		await insertSession(db, id);
		await db.prepare("INSERT INTO messages (id, session_id, source, role, content_text) VALUES (?, ?, 'pi', 'user', ?)").run(`raw-${id}-${n}`, id, text);
	};

	it("builds the index from the messages of a database that had none, and leaves a built index alone", async () => {
		const { db, close } = await tempDb();
		try {
			await raw(db, "sa", "zookeeper quorum", 1);
			await raw(db, "sb", "kafka quorum", 1);
			assert.deepEqual(await termsOf(db, "sa"), [], "rows written outside sync are not indexed until a migration reads them");
			await migrate(db);
			assert.deepEqual((await termsOf(db, "sa")).sort(), ["quorum", "zookeeper"]);

			await db.prepare("UPDATE session_terms SET tf = 99 WHERE session_id = 'sa' AND term = 'zookeeper'").run();
			await migrate(db);
			const tf = (await sessionKeywords(db, "sa")).keywords.find((k) => k.term === "zookeeper")!.tf;
			assert.equal(tf, 99, "a second migration does not rebuild an index that is built");
		} finally {
			await close();
		}
	});

	it("rebuilds an index written under other rules", async () => {
		const { db, close } = await tempDb();
		try {
			await raw(db, "sa", "zookeeper quorum", 1);
			await migrate(db);
			await db.exec(`
				DROP TRIGGER session_terms_ai;
				DROP TABLE session_terms;
				DROP TABLE term_sessions;
				CREATE TABLE term_sessions (term TEXT PRIMARY KEY, sessions INTEGER NOT NULL) WITHOUT ROWID;
				CREATE TABLE session_terms (/* keyword rules ${KEYWORD_RULES_VERSION - 1} */ session_id TEXT NOT NULL, term TEXT NOT NULL, tf INTEGER NOT NULL, PRIMARY KEY (session_id, term)) WITHOUT ROWID;
				INSERT INTO session_terms VALUES ('sa', 'stale', 7);
				INSERT INTO term_sessions VALUES ('stale', 1);
			`);
			await migrate(db);
			assert.deepEqual((await termsOf(db, "sa")).sort(), ["quorum", "zookeeper"]);
			const stale = (await db.prepare("SELECT COUNT(*) AS n FROM term_sessions WHERE term = 'stale'").get()) as { n: number };
			assert.equal(stale.n, 0);
		} finally {
			await close();
		}
	});

	it("keeps each term's session count equal to the sessions that hold it", async () => {
		const { db, close } = await tempDb();
		try {
			await session(db, "sa", ["alpha beta gamma", "alpha delta"]);
			await session(db, "sb", ["alpha beta"]);
			await session(db, "sc", ["epsilon"]);
			const drift = (await db
				.prepare(
					`SELECT t.term, t.sessions, (SELECT COUNT(*) FROM session_terms s WHERE s.term = t.term) AS actual
					   FROM term_sessions t WHERE t.sessions <> (SELECT COUNT(*) FROM session_terms s WHERE s.term = t.term)`,
				)
				.all()) as unknown[];
			assert.deepEqual(drift, []);
			const alpha = (await db.prepare("SELECT sessions FROM term_sessions WHERE term = 'alpha'").get()) as { sessions: number };
			assert.equal(alpha.sessions, 2);
		} finally {
			await close();
		}
	});
});

describe("term index: an index that predates it", () => {
	it("names the command that builds it instead of the missing table", async () => {
		const { db, close } = await tempDb();
		try {
			await session(db, "sa", ["alpha beta"]);
			await db.exec("DROP TRIGGER session_terms_ai; DROP TABLE session_terms; DROP TABLE term_sessions;");
			await assert.rejects(() => sessionKeywords(db, "sa"), /no term index yet; run `prospect sync`/);
		} finally {
			await close();
		}
	});
});

describe("term index: cost of one read", () => {
	it("reads the session's rows by primary key and each term's counter by primary key, scanning nothing else", async () => {
		const { db, close } = await tempDb();
		try {
			const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${SESSION_TERM_STATS_SQL}`).all("sa")) as Array<{ detail: string }>;
			const details = plan.map((p) => p.detail).join("\n");
			assert.match(details, /SEARCH t USING (COVERING )?INDEX sqlite_autoindex_session_terms_1 \(session_id=\?\)|SEARCH t USING PRIMARY KEY \(session_id=\?\)/);
			assert.match(details, /SEARCH c USING (COVERING )?(INDEX sqlite_autoindex_term_sessions_1|PRIMARY KEY) \(term=\?\)/);
			assert.doesNotMatch(details, /SCAN/);
		} finally {
			await close();
		}
	});
});
