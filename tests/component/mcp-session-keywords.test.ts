/**
 * Component tests for the `session_keywords` MCP tool: the third tool of the
 * session-search server, over an in-memory transport. Real SQLite (temp file),
 * synthetic sessions, no network.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { tempDb, insertSession, insertMessages } from "./helpers.js";
import { openAsyncDatabase, type AsyncDatabase } from "../../src/db/async-db.js";
import { createSessionSearchServer } from "../../src/mcp/server.js";
import type { SessionKeywords } from "../../src/db/keyword-queries.js";

let dbPath: string;
let closeTemp: () => Promise<void>;
let writer: AsyncDatabase;
let reader: AsyncDatabase;

before(async () => {
	dbPath = path.join(os.tmpdir(), `prospect-mcp-keywords-${process.pid}-${Date.now()}.db`);
	const temp = await tempDb(dbPath);
	closeTemp = temp.close;
	writer = temp.db;
	await insertSession(writer, "s-zoo");
	await insertSession(writer, "s-kafka");
	await insertSession(writer, "s-empty");
	await insertMessages(writer, "s-zoo", [
		{ role: "user", text: "zookeeper quorum failed during deploy" },
		{ role: "assistant", text: "restarting the zookeeper ensemble, then deploy again" },
	]);
	await insertMessages(writer, "s-kafka", [{ role: "user", text: "kafka consumer lag during deploy" }]);
	reader = openAsyncDatabase(dbPath, { readonly: true });
});

after(async () => {
	await reader.close();
	await closeTemp();
});

async function connect(db: AsyncDatabase = reader): Promise<{ client: Client; stop: () => Promise<void> }> {
	const server = createSessionSearchServer(db);
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test", version: "0.0.0" });
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	return { client, stop: () => client.close() };
}

const textOf = (result: unknown): string =>
	(result as { content: Array<{ type: string; text?: string }> }).content.map((c) => c.text ?? "").join("");

describe("session_keywords over an in-memory transport", () => {
	it("is listed with a schema that requires a session_id and bounds the limit, and tells the agent where the id comes from", async () => {
		const { client, stop } = await connect();
		try {
			const { tools } = await client.listTools();
			const tool = tools.find((t) => t.name === "session_keywords");
			assert.ok(tool, "session_keywords is listed");
			assert.deepEqual(tool.inputSchema.required, ["session_id"]);
			const props = tool.inputSchema.properties as Record<string, { maximum?: number; minimum?: number }>;
			assert.equal(props["limit"]?.maximum, 100);
			assert.equal(props["limit"]?.minimum, 1);
			assert.match(tool.description ?? "", /search_sessions/);
		} finally {
			await stop();
		}
	});

	it("returns the session's most distinctive terms as text and structured content", async () => {
		const { client, stop } = await connect();
		try {
			const result = await client.callTool({ name: "session_keywords", arguments: { session_id: "s-zoo", limit: 3 } });
			assert.notEqual(result.isError, true);
			const structured = result.structuredContent as SessionKeywords;
			assert.equal(structured.session_id, "s-zoo");
			assert.equal(structured.session_count, 3);
			assert.equal(structured.keywords.length, 3);
			assert.equal(structured.keywords[0]!.term, "zookeeper");
			assert.deepEqual(JSON.parse(textOf(result)), structured);
		} finally {
			await stop();
		}
	});

	it("defaults to 50 terms", async () => {
		const { client, stop } = await connect();
		try {
			const result = await client.callTool({ name: "session_keywords", arguments: { session_id: "s-zoo" } });
			const structured = result.structuredContent as SessionKeywords;
			assert.equal(structured.keywords.length, structured.terms_considered);
			assert.ok(structured.keywords.length <= 50);
		} finally {
			await stop();
		}
	});

	it("returns an empty list, not an error, for a session that has no text yet", async () => {
		const { client, stop } = await connect();
		try {
			const result = await client.callTool({ name: "session_keywords", arguments: { session_id: "s-empty" } });
			assert.notEqual(result.isError, true);
			assert.deepEqual((result.structuredContent as SessionKeywords).keywords, []);
		} finally {
			await stop();
		}
	});

	it("reflects a session synced after an earlier call, with no refresh", async () => {
		const { client, stop } = await connect();
		try {
			const before = (await client.callTool({ name: "session_keywords", arguments: { session_id: "s-zoo" } })).structuredContent as SessionKeywords;
			const zooBefore = before.keywords.find((k) => k.term === "zookeeper")!;
			await insertSession(writer, "s-late");
			await insertMessages(writer, "s-late", [{ role: "user", text: "zookeeper migration plan" }]);
			const after = (await client.callTool({ name: "session_keywords", arguments: { session_id: "s-zoo" } })).structuredContent as SessionKeywords;
			const zooAfter = after.keywords.find((k) => k.term === "zookeeper")!;
			assert.equal(zooAfter.sdf, zooBefore.sdf + 1);
			assert.ok(zooAfter.score < zooBefore.score);
		} finally {
			await stop();
		}
	});

	it("reports an unknown session as a tool error that names the id", async () => {
		const { client, stop } = await connect();
		try {
			const result = await client.callTool({ name: "session_keywords", arguments: { session_id: "nope" } });
			assert.equal(result.isError, true);
			assert.match(textOf(result), /no session 'nope'/);
		} finally {
			await stop();
		}
	});

	it("reports a bad argument as a tool error", async () => {
		const { client, stop } = await connect();
		try {
			for (const args of [{}, { session_id: "" }, { session_id: "s-zoo", limit: 0 }, { session_id: "s-zoo", limit: 101 }, { session_id: "s-zoo", extra: 1 }]) {
				const result = await client.callTool({ name: "session_keywords", arguments: args });
				assert.equal(result.isError, true, JSON.stringify(args));
				assert.match(textOf(result), /invalid arguments/);
			}
		} finally {
			await stop();
		}
	});

	it("reports an index that predates the term index as a tool error that names `prospect sync`", async () => {
		const oldPath = path.join(os.tmpdir(), `prospect-mcp-keywords-old-${process.pid}-${Date.now()}.db`);
		const old = await tempDb(oldPath);
		await insertSession(old.db, "s-old");
		await old.db.exec("DROP TRIGGER session_terms_ai; DROP TABLE session_terms; DROP TABLE term_sessions;");
		const oldReader = openAsyncDatabase(oldPath, { readonly: true });
		const { client, stop } = await connect(oldReader);
		try {
			const result = await client.callTool({ name: "session_keywords", arguments: { session_id: "s-old" } });
			assert.equal(result.isError, true);
			assert.match(textOf(result), /run `prospect sync`/);
		} finally {
			await stop();
			await oldReader.close();
			await old.close();
		}
	});
});
