import * as net from "node:net";
import * as readline from "node:readline";
import { parseExternResult } from "./variant-runner.js";

/**
 * Host process for a variant program bound with the live-extern flag. The tool
 * starts it and writes one `{"extern", "arg"}` line per extern call; this
 * process forwards each call to the bench over `PROSPECT_BENCH_SOCKET` and
 * writes back one `{"result"}` line. Nothing else is printed to stdout.
 */
function main(): void {
	const socketPath = process.env["PROSPECT_BENCH_SOCKET"];
	if (!socketPath) throw new Error("PROSPECT_BENCH_SOCKET is not set");
	const socket = net.createConnection(socketPath);
	let nextId = 1;
	const pending = new Map<number, (line: string) => void>();
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		let nl: number;
		while ((nl = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			if (!line.trim()) continue;
			const reply = JSON.parse(line) as { id: number; result?: unknown; error?: string };
			const done = pending.get(reply.id);
			if (!done) continue;
			pending.delete(reply.id);
			if (reply.error !== undefined) throw new Error(`bench host: ${reply.error}`);
			done(JSON.stringify({ result: reply.result }) + "\n");
		}
	});
	const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
	rl.on("line", (line) => {
		if (!line.trim()) return;
		const call = JSON.parse(line) as { extern: string; arg: unknown };
		const id = nextId++;
		pending.set(id, (out) => process.stdout.write(out));
		socket.write(JSON.stringify({ id, extern: call.extern, arg: call.arg }) + "\n");
	});
	rl.on("close", () => socket.end());
	void parseExternResult;
}

main();
