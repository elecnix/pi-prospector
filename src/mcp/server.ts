/**
 * The session-search MCP server. `createSessionSearchServer` wires the tools
 * in `tools.ts` to the SDK's low-level server; `serveSessionSearch` opens the
 * index read-only and serves it over stdio until stdin closes.
 *
 * Stdout is the protocol channel: nothing here, and nothing it calls, may
 * print to it. Messages go to stderr.
 */

import * as fs from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { openAsyncDatabase, type AsyncDatabase } from "../db/async-db.js";
import { callSessionSearchTool, SESSION_SEARCH_TOOLS } from "./tools.js";

const PACKAGE_VERSION = (JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** An MCP server that answers the two session-search tools from `db`. Not yet connected to a transport. */
export function createSessionSearchServer(db: AsyncDatabase): Server {
	const server = new Server({ name: "prospect", version: PACKAGE_VERSION }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: SESSION_SEARCH_TOOLS.map((t) => ({ ...t })) }));
	server.setRequestHandler(CallToolRequestSchema, async (request) => ({
		...(await callSessionSearchTool(db, request.params.name, request.params.arguments ?? {})),
	}));
	return server;
}

/**
 * Serve the index at `dbPath` over stdio. Resolves when the client closes the
 * connection or stdin ends. Throws, before opening anything, when the database
 * file does not exist: a read-only open must never create one.
 */
export async function serveSessionSearch(dbPath: string): Promise<void> {
	if (!fs.existsSync(dbPath)) {
		throw new Error(`database not found at ${dbPath}; run \`prospect sync\` first or set PROSPECTOR_DB_PATH`);
	}
	const db = openAsyncDatabase(dbPath, { readonly: true });
	const server = createSessionSearchServer(db);
	const closed = new Promise<void>((resolve) => {
		server.onclose = resolve;
		// The SDK's stdio transport watches stdin for data and errors only.
		process.stdin.once("end", () => void server.close().finally(resolve));
	});
	try {
		await server.connect(new StdioServerTransport());
		await closed;
	} finally {
		await db.close();
	}
}
