import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tempDb } from "./helpers.js";
import { ASSISTANT_GENERATIONS_SQL, SESSION_MESSAGES_SQL } from "../../src/db/queries.js";

/**
 * A session's assistant generations must be found through the session, never
 * through `idx_messages_role` (#430). Without `sqlite_stat1` the planner rates
 * `role = ?` and `session_id = ?` alike, and `idx_messages_role` also yields
 * rowid order, so it can win the tie. Then each lookup reads every assistant
 * message in the corpus, and decode-collapse makes 100 lookups to build its
 * reference.
 */
async function plan(sql: string): Promise<string[]> {
	const t = await tempDb();
	try {
		const rows = (await t.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("a-session")) as Array<{ detail: string }>;
		return rows.map((r) => r.detail);
	} finally {
		await t.close();
	}
}

describe("messages query plans", () => {
	it("finds a session's assistant generations by session and role", async () => {
		const details = await plan(ASSISTANT_GENERATIONS_SQL);
		assert.deepEqual(details, ["SEARCH messages USING INDEX idx_messages_session_role (session_id=? AND role=?)"]);
	});

	it("reads a whole session through the session index, in rowid order with no sort", async () => {
		const details = await plan(SESSION_MESSAGES_SQL);
		assert.deepEqual(details, ["SEARCH messages USING INDEX idx_messages_session (session_id=?)"]);
	});
});
