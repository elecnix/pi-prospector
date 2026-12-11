import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { main } from "../../src/cli.js";

async function capture(argv: string[]): Promise<{ code: number; out: string; err: string }> {
	const log = console.log;
	const error = console.error;
	let out = "";
	let err = "";
	console.log = (...p: unknown[]) => void (out += `${p.map(String).join(" ")}\n`);
	console.error = (...p: unknown[]) => void (err += `${p.map(String).join(" ")}\n`);
	try {
		return { code: await main(argv), out, err };
	} finally {
		console.log = log;
		console.error = error;
	}
}

describe("prospect mcp in the CLI", () => {
	it("is listed in the usage", async () => {
		const { out } = await capture([]);
		assert.match(out, /^ {2}mcp +Serve session search to agents over MCP \(stdio\)\./m);
	});

	it("prints its own help for `help mcp` and `mcp --help`, naming every tool", async () => {
		const viaHelp = await capture(["help", "mcp"]);
		const viaFlag = await capture(["mcp", "--help"]);
		assert.equal(viaHelp.code, 0);
		assert.equal(viaFlag.code, 0);
		assert.equal(viaFlag.out, viaHelp.out);
		assert.match(viaHelp.out, /search_sessions/);
		assert.match(viaHelp.out, /search_session_messages/);
		assert.match(viaHelp.out, /session_keywords/);
	});

	it("is not a slash command: the command table does not carry it", async () => {
		const { COMMANDS } = await import("../../src/commands/registry.js");
		// The table names commands with a `prospect-` prefix and the CLI strips it, so guard both spellings.
		assert.deepEqual(COMMANDS.filter((c) => c.name === "mcp" || c.name === "prospect-mcp"), []);
	});
});
