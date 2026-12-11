import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseKeywordsArgs, renderKeywords } from "../../src/commands/keywords.js";
import { DEFAULT_KEYWORDS } from "../../src/keywords/score.js";

describe("parseKeywordsArgs", () => {
	it("takes the session id and defaults the limit", () => {
		assert.deepEqual(parseKeywordsArgs("abc-123"), { sessionId: "abc-123", limit: DEFAULT_KEYWORDS });
	});

	it("takes --limit before or after the id", () => {
		assert.deepEqual(parseKeywordsArgs("abc --limit 7"), { sessionId: "abc", limit: 7 });
		assert.deepEqual(parseKeywordsArgs("--limit 7 abc"), { sessionId: "abc", limit: 7 });
	});

	it("rejects a missing id, a second id, a bad limit, and an unknown flag, naming the usage", () => {
		for (const bad of ["", "a b", "abc --limit", "abc --limit 0", "abc --limit 2.5", "abc --limit x", "abc --top 3"]) {
			assert.throws(() => parseKeywordsArgs(bad), /--limit|session id|unknown flag/, bad);
		}
		assert.throws(() => parseKeywordsArgs(""), /Usage: prospect keywords/);
	});
});

describe("renderKeywords", () => {
	const report = {
		session_id: "s1",
		session_message_count: 4,
		session_count: 9,
		terms_considered: 12,
		keywords: [
			{ term: "zookeeper", score: 7.8123, tf: 5, sdf: 1 },
			{ term: "cluster", score: 1.2, tf: 3, sdf: 4 },
		],
	};

	it("numbers the terms best first with score, use count, and session count", () => {
		const text = renderKeywords(report);
		assert.match(text, /Keywords of session s1: top 2 of 12 terms, from 4 message\(s\), ranked against 9 session\(s\)/);
		assert.match(text, /1\. zookeeper {2}score {3}7\.81 · used 5× · only this session/);
		assert.match(text, /2\. cluster {4}score {3}1\.20 · used 3× · 4 sessions/);
	});

	it("says a session with no keywords has none, instead of printing an empty list", () => {
		assert.match(renderKeywords({ ...report, keywords: [], terms_considered: 0, session_message_count: 0 }), /has no keywords yet/);
	});
});
