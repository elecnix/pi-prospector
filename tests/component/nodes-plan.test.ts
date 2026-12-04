import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tempDb } from "./helpers.js";
import { lineageHeadsSql, NODES_BY_ANALYZER_SQL } from "../../src/db/analysis-queries.js";

/**
 * One session's nodes of one analyzer must be found through the session. Without
 * `sqlite_stat1` the planner rates `analyzer_id = ?` and `session_id = ?` alike,
 * and can pick `idx_nodes_analyzer`. Then each lookup reads every node that
 * analyzer ever wrote, across the corpus, to find one session's few. The
 * lineage heads run once per analyzer per session, so a corpus run pays that
 * read thousands of times.
 */
async function plan(sql: string, params: unknown[]): Promise<string[]> {
	const t = await tempDb();
	try {
		const rows = (await t.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params)) as Array<{ detail: string }>;
		return rows.map((r) => r.detail);
	} finally {
		await t.close();
	}
}

/** The plan line that reads `analysis_nodes` for the outer query. */
function nodesSearch(details: string[]): string | undefined {
	return details.find((d) => /^(SEARCH|SCAN) (analysis_nodes|n)\b/.test(d));
}

const SESSION_ANALYZER = "USING INDEX idx_nodes_session_analyzer (session_id=? AND analyzer_id=?)";

describe("analysis_nodes query plans", () => {
	it("finds one session's lineage heads of one analyzer by session and analyzer", async () => {
		const details = await plan(lineageHeadsSql(true, false), ["an-analyzer", "a-session"]);
		assert.equal(nodesSearch(details), `SEARCH analysis_nodes ${SESSION_ANALYZER}`);
	});

	it("finds one session's lineage heads with content by session and analyzer", async () => {
		const details = await plan(lineageHeadsSql(true, true), ["an-analyzer", "a-session"]);
		assert.equal(nodesSearch(details), `SEARCH analysis_nodes ${SESSION_ANALYZER}`);
	});

	it("finds one session's nodes of one analyzer by session and analyzer", async () => {
		const details = await plan(NODES_BY_ANALYZER_SQL, ["an-analyzer", "a-session"]);
		assert.equal(nodesSearch(details), `SEARCH analysis_nodes ${SESSION_ANALYZER}`);
	});
});
