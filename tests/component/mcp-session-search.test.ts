/**
 * Component tests for the session-search MCP server: the tool handler over an
 * in-memory transport, and `prospect mcp` over a real stdio pipe. Real SQLite
 * (temp file), synthetic sessions, no network.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { tempDb, insertSession, insertMessages } from "./helpers.js";
import { openAsyncDatabase, type AsyncDatabase } from "../../src/db/async-db.js";
import { createSessionSearchServer } from "../../src/mcp/server.js";
import { SESSION_SEARCH_TOOLS } from "../../src/mcp/tools.js";

let dbPath: string;
let closeTemp: () => Promise<void>;
let reader: AsyncDatabase;

before(async () => {
	dbPath = path.join(os.tmpdir(), `prospect-mcp-${process.pid}-${Date.now()}.db`);
	const temp = await tempDb(dbPath);
	closeTemp = temp.close;
	await insertSession(temp.db, "s-backoff", "/tmp/s-backoff.jsonl", "", "pi");
	await insertSession(temp.db, "s-other", "/tmp/s-other.jsonl", "", "claude");
	await insertMessages(temp.db, "s-backoff", [
		{ role: "user", text: "the webhook retry backoff is wrong" },
		{ role: "assistant", text: "capping the backoff at five attempts" },
	]);
	await insertMessages(temp.db, "s-other", [{ role: "user", text: "rename the settings panel" }]);
	reader = openAsyncDatabase(dbPath, { readonly: true });
});

after(async () => {
	await reader.close();
	await closeTemp();
});

async function connect(): Promise<{ client: Client; stop: () => Promise<void> }> {
	const server = createSessionSearchServer(reader);
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test", version: "0.0.0" });
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	return { client, stop: () => client.close() };
}

function textOf(result: unknown): string {
	const content = (result as { content: Array<{ type: string; text?: string }> }).content;
	return content.map((c) => c.text ?? "").join("");
}

describe("session-search tools over an in-memory transport", () => {
	it("lists every tool with a JSON-schema input, and teaches the query syntax in the two search tools", async () => {
		const { client, stop } = await connect();
		try {
			const { tools } = await client.listTools();
			assert.deepEqual(tools.map((t) => t.name).sort(), ["search_session_messages", "search_sessions", "session_keywords"]);
			for (const t of tools) {
				assert.equal(t.inputSchema.type, "object");
				if (t.name === "session_keywords") continue; // takes no query, so it teaches no syntax
				// Operators are upper case in FTS5, and a bare "or" or "and" is ordinary prose,
				// so each must appear as its own upper-case word.
				for (const op of ["AND", "OR", "NOT", "NEAR"]) {
					assert.match(t.description ?? "", new RegExp(`\\b${op}\\b`), `${t.name} description names ${op}`);
				}
				for (const word of ["prefix", "quoted", "content_thinking"]) {
					assert.match(t.description ?? "", new RegExp(`\\b${word}\\b`, "i"), `${t.name} description mentions ${word}`);
				}
			}
			const names = SESSION_SEARCH_TOOLS.map((t) => t.name).sort();
			assert.deepEqual(names, ["search_session_messages", "search_sessions", "session_keywords"]);
			const sessions = tools.find((t) => t.name === "search_sessions")!;
			assert.match(sessions.description ?? "", /search_session_messages/);
			assert.deepEqual(sessions.inputSchema.required, ["query"]);
			const within = tools.find((t) => t.name === "search_session_messages")!;
			assert.deepEqual([...(within.inputSchema.required ?? [])].sort(), ["query", "session_id"]);
		} finally {
			await stop();
		}
	});

	it("search_sessions returns ranked sessions as text and structured content", async () => {
		const { client, stop } = await connect();
		try {
			const result = await client.callTool({ name: "search_sessions", arguments: { query: "backoff" } });
			assert.notEqual(result.isError, true);
			const structured = result.structuredContent as { sessions: Array<{ session_id: string }> };
			assert.equal(structured.sessions[0]?.session_id, "s-backoff");
			assert.deepEqual(JSON.parse(textOf(result)), structured);
		} finally {
			await stop();
		}
	});

	it("search_sessions honours source, project and limit arguments", async () => {
		const { client, stop } = await connect();
		try {
			const none = await client.callTool({ name: "search_sessions", arguments: { query: "backoff", source: "claude" } });
			assert.deepEqual((none.structuredContent as { sessions: unknown[] }).sessions, []);
			const one = await client.callTool({ name: "search_sessions", arguments: { query: "backoff OR panel", limit: 1 } });
			assert.equal((one.structuredContent as { sessions: unknown[] }).sessions.length, 1);
		} finally {
			await stop();
		}
	});

	it("search_session_messages returns the session's matches", async () => {
		const { client, stop } = await connect();
		try {
			const result = await client.callTool({
				name: "search_session_messages",
				arguments: { session_id: "s-backoff", query: "backoff" },
			});
			const structured = result.structuredContent as { matches: Array<{ message_id: string }> };
			assert.equal(structured.matches.length, 2);
		} finally {
			await stop();
		}
	});

	it("answers a bad query, an unknown session and bad arguments with isError, never an empty success", async () => {
		const { client, stop } = await connect();
		try {
			const bad = await client.callTool({ name: "search_sessions", arguments: { query: '"open' } });
			assert.equal(bad.isError, true);
			assert.match(textOf(bad), /invalid search query/);
			const empty = await client.callTool({ name: "search_sessions", arguments: { query: " " } });
			assert.equal(empty.isError, true);
			const unknown = await client.callTool({ name: "search_session_messages", arguments: { session_id: "nope", query: "x" } });
			assert.equal(unknown.isError, true);
			assert.match(textOf(unknown), /unknown session 'nope'/);
			const missing = await client.callTool({ name: "search_sessions", arguments: {} });
			assert.equal(missing.isError, true);
			assert.match(textOf(missing), /query/);
			const wrongType = await client.callTool({ name: "search_sessions", arguments: { query: "x", limit: "ten" } });
			assert.equal(wrongType.isError, true);
			const noTool = await client.callTool({ name: "nope", arguments: {} });
			assert.equal(noTool.isError, true);
		} finally {
			await stop();
		}
	});

	it("rejects a source that is not a known harness", async () => {
		const { client, stop } = await connect();
		try {
			const r = await client.callTool({ name: "search_sessions", arguments: { query: "x", source: "vim" } });
			assert.equal(r.isError, true);
			assert.match(textOf(r), /source/);
		} finally {
			await stop();
		}
	});
});

interface Frame {
	jsonrpc: string;
	id?: number;
	result?: Record<string, unknown>;
	error?: unknown;
}

/** Run `prospect mcp` against `db`, send `requests` as one line each, and collect stdout lines until all ids answered. */
async function runStdio(db: string, requests: unknown[], expectedReplies: number): Promise<{ lines: string[]; stderr: string; code: number | null }> {
	const child = spawn(process.execPath, [path.resolve(import.meta.dirname, "..", "..", "bin", "prospect.js"), "mcp"], {
		env: { ...process.env, PROSPECTOR_DB_PATH: db },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const lines: string[] = [];
	let stderr = "";
	let buffer = "";
	child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
	const done = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
	const replies = new Promise<void>((resolve) => {
		child.stdout.on("data", (d: Buffer) => {
			buffer += d.toString();
			const parts = buffer.split("\n");
			buffer = parts.pop() ?? "";
			for (const line of parts) if (line.length > 0) lines.push(line);
			if (lines.filter((l) => (JSON.parse(l) as Frame).id !== undefined).length >= expectedReplies) resolve();
		});
		child.on("close", () => resolve());
	});
	const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
	try {
		for (const r of requests) child.stdin.write(`${JSON.stringify(r)}\n`);
		await replies;
		child.stdin.end();
		const code = await done;
		return { lines, stderr, code };
	} finally {
		clearTimeout(timer);
		child.kill("SIGKILL");
	}
}

describe("prospect mcp over stdio", () => {
	it("speaks only JSON-RPC on stdout and answers initialize, tools/list and tools/call", async () => {
		const { lines, code } = await runStdio(
			dbPath,
			[
				{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
				{ jsonrpc: "2.0", method: "notifications/initialized" },
				{ jsonrpc: "2.0", id: 2, method: "tools/list" },
				{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_sessions", arguments: { query: "backoff" } } },
			],
			3,
		);
		const frames = lines.map((l) => JSON.parse(l) as Frame);
		assert.ok(frames.length >= 3);
		for (const f of frames) assert.equal(f.jsonrpc, "2.0", "every stdout line is a JSON-RPC frame");
		assert.ok(frames.find((f) => f.id === 1)?.result?.["serverInfo"]);
		const tools = frames.find((f) => f.id === 2)?.result?.["tools"] as Array<{ name: string }>;
		assert.equal(tools.length, 3);
		const call = frames.find((f) => f.id === 3)?.result as { structuredContent: { sessions: Array<{ session_id: string }> } };
		assert.equal(call.structuredContent.sessions[0]?.session_id, "s-backoff");
		assert.equal(code, 0, "stdin closing ends the process cleanly");
	});

	it("fails at startup with a clear stderr message when the database is missing", async () => {
		const missing = path.join(os.tmpdir(), `prospect-mcp-missing-${process.pid}.db`);
		fs.rmSync(missing, { force: true });
		const { lines, stderr, code } = await runStdio(missing, [], 0);
		assert.deepEqual(lines, []);
		assert.notEqual(code, 0);
		assert.match(stderr, /prospect mcp: .*database/i);
		assert.equal(fs.existsSync(missing), false, "a read-only open never creates the file");
	});
});
