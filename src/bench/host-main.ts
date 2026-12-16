import * as net from "node:net";
import * as readline from "node:readline";
import { ReplyOrderer } from "./variant-runner.js";

/**
 * Host process for a variant program bound with the live-extern flag. The tool
 * starts it and writes one `{"extern", "arg"}` line per extern call; this
 * process forwards each call to the bench over `PROSPECT_BENCH_SOCKET` and
 * writes back one `{"result"}` line per call, in the order the calls arrived.
 * A bench error becomes a result line carrying an `error` member, so the tool
 * reports it instead of the host dying. Nothing else is printed to stdout.
 */
function main(): void {
	const socketPath = process.env["PROSPECT_BENCH_SOCKET"];
	if (!socketPath) throw new Error("PROSPECT_BENCH_SOCKET is not set");
	const socket = net.createConnection(socketPath);
	const orderer = new ReplyOrderer();
	const write = (lines: string[]) => {
		for (const line of lines) process.stdout.write(line);
	};
	socket.on("error", () => {
		process.exitCode = 1;
	});
	let buffer = "";
	let nextRequestId = 1;
	// Calls sent to the bench whose reply has not arrived yet. Stdin may close before the tool reads its results, so the socket ends only once every sent call has its reply.
	let pending = 0;
	let stdinClosed = false;
	const endWhenDrained = () => {
		if (stdinClosed && pending === 0) socket.end();
	};
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		let nl: number;
		while ((nl = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			if (!line.trim()) continue;
			let reply: { id: number; result?: unknown; error?: string };
			try {
				reply = JSON.parse(line) as { id: number; result?: unknown; error?: string };
			} catch {
				continue;
			}
			pending = Math.max(0, pending - 1);
			const out = reply.error !== undefined ? JSON.stringify({ result: { error: reply.error } }) : JSON.stringify({ result: reply.result });
			write(orderer.push(reply.id, out + "\n"));
			endWhenDrained();
		}
	});
	const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
	rl.on("line", (line) => {
		if (!line.trim()) return;
		let call: { extern: string; arg: unknown };
		try {
			call = JSON.parse(line) as { extern: string; arg: unknown };
		} catch {
			return;
		}
		const id = nextRequestId++;
		pending++;
		socket.write(JSON.stringify({ id, extern: call.extern, arg: call.arg }) + "\n");
	});
	rl.on("close", () => {
		stdinClosed = true;
		endWhenDrained();
	});
}

main();
