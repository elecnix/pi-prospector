import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { buildRunnerArgs, parseExternResult, type RunnerRunConfig, type VariantContext, type VariantResult, type VariantRunner } from "./variant-runner.js";

/**
 * An extern name comes qualified from the tool (`Module.name`). The bench matches
 * the whole name or a dotted suffix, so `Bench.model_call` and `model_call` both
 * reach the model seam and `Bench.vale_check` reaches the Vale checker, while a
 * different operation such as `model.call` stays an unknown extern.
 */
export function matchesExtern(name: unknown, wanted: string): boolean {
	if (typeof name !== "string") return false;
	return name === wanted || name.endsWith(`.${wanted}`);
}

/**
 * The host process the variant tool spawns with its bind flag. It reads one
 * `{"extern": …, "arg": …}` line from stdin, forwards the call to the bench over
 * the socket named in `PROSPECT_BENCH_SOCKET`, and writes one `{"result": …}` line.
 */
const HOST_MAIN = path.join(import.meta.dirname, "host-main.ts");

export interface CommandRunnerOptions {
	/** Path to the variant tool executable (or a wrapper script). */
	bin: string;
	/** The flag that binds a live extern process; configurable because its name may change. */
	bindFlag: string;
	/** Module and operator the variant program runs. */
	moduleOp: string;
	/** Directory holding the variant programs and their shared prelude. */
	variantDir: string;
	/** Extra module files every variant imports, relative to `variantDir`. */
	preludeFiles?: string[];
	timeoutMs?: number;
}

interface HostReply {
	id: number;
	result?: unknown;
	error?: string;
}

/**
 * Run one variant program as an external process. The bench serves the
 * program's extern calls (`model_call`, `vale_check`) over a local socket, so
 * every model call still goes through the recipe-keyed store and the wire store.
 */
export class CommandVariantRunner implements VariantRunner {
	constructor(private readonly options: CommandRunnerOptions) {}

	async run(ctx: VariantContext): Promise<VariantResult> {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prospect-bench-variant-"));
		const socketPath = path.join(tmp, "host.sock");
		const argPath = path.join(tmp, "arg.json");
		fs.writeFileSync(argPath, JSON.stringify({ variant: ctx.variant, text: ctx.text, textSha256: ctx.textSha256 }));
		const hostCommand = [process.execPath, "--import", "tsx", HOST_MAIN];
		const cfg: RunnerRunConfig = {
			bin: this.options.bin,
			bindFlag: this.options.bindFlag,
			hostCommand,
			moduleOp: this.options.moduleOp,
			argPath,
			files: [...(this.options.preludeFiles ?? []).map((f) => path.resolve(this.options.variantDir, f)), path.resolve(this.options.variantDir, ctx.variant.file)],
		};
		const sockets = new Set<net.Socket>();
		// allowHalfOpen keeps the writable side of a socket open when the host sends FIN on stdin EOF, so replies to calls already in flight still arrive.
		const server = net.createServer({ allowHalfOpen: true }, (socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			// The host ends its side only after every reply arrived, so once its FIN arrives the bench can close its side too.
			socket.on("end", () => socket.end());
			this.serve(socket, ctx);
		});
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(socketPath, () => resolve());
			});
			const stdout = await this.spawnTool(cfg, socketPath);
			return parseRunnerOutput(stdout);
		} finally {
			server.close();
			// An orphan host that survived the run must not hold a socket open and keep the bench process alive.
			for (const socket of sockets) socket.destroy();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	}

	private serve(socket: net.Socket, ctx: VariantContext): void {
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("error", () => {});
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let nl: number;
			while ((nl = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				if (!line.trim()) continue;
				void this.handleLine(line, ctx).then((reply) => {
					if (!socket.destroyed) socket.write(JSON.stringify(reply) + "\n");
				});
			}
		});
	}

	private async handleLine(line: string, ctx: VariantContext): Promise<HostReply> {
		let id = 0;
		try {
			const parsed = JSON.parse(line) as { id?: number; extern?: string; arg?: unknown };
			id = typeof parsed.id === "number" ? parsed.id : 0;
			if (matchesExtern(parsed.extern, "model_call")) {
				const arg = parsed.arg as { modelId: string; system: string; staticInstructions: string; text: string; draw: number };
				const result = await ctx.callModel({ modelId: arg.modelId, system: arg.system, staticInstructions: arg.staticInstructions, text: arg.text, draw: arg.draw ?? 0 });
				return { id, result };
			}
			if (matchesExtern(parsed.extern, "vale_check")) {
				const arg = parsed.arg as { text: string };
				return { id, result: await ctx.checkVale(arg.text) };
			}
			return { id, error: `unknown extern ${String(parsed.extern)}` };
		} catch (err) {
			return { id, error: err instanceof Error ? err.message : String(err) };
		}
	}

	private spawnTool(cfg: RunnerRunConfig, socketPath: string): Promise<string> {
		const args = buildRunnerArgs(cfg);
		const timeoutMs = this.options.timeoutMs ?? 120_000;
		return new Promise((resolve, reject) => {
			// detached puts the tool in its own process group, so a timeout can kill the tool and the host process it spawned together.
			const child = spawn(cfg.bin, args, { env: { ...process.env, PROSPECT_BENCH_SOCKET: socketPath }, stdio: ["ignore", "pipe", "pipe"], detached: true });
			let stdout = "";
			let stderr = "";
			let settled = false;
			const finish = (err: Error | null, out?: string): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (err) reject(err);
				else resolve(out ?? "");
			};
			const timer = setTimeout(() => {
				// The host process can hold the tool's stdio pipes open and wait on the bench socket, so the timeout settles the run here instead of waiting for "close".
				try {
					if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
				} catch {
					/* the group has already ended */
				}
				try {
					child.kill("SIGKILL");
				} catch {
					/* the tool has already ended */
				}
				finish(new Error(`variant tool timed out after ${timeoutMs} ms`));
			}, timeoutMs);
			child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
			child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
			child.on("error", (err) => finish(new Error(`variant tool could not start (${cfg.bin}): ${err.message}`)));
			child.on("close", (code, signal) => {
				if (code !== 0) finish(new Error(`variant tool exited ${code ?? signal}: ${stderr.slice(-400)}`));
				else finish(null, stdout);
			});
		});
	}
}

/** The last JSON line the variant tool prints is the result: `{rewrite, rewrites, trace}`. */
export function parseRunnerOutput(stdout: string): VariantResult {
	const lines = stdout
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	for (let i = lines.length - 1; i >= 0; i--) {
		try {
			const parsed = JSON.parse(lines[i]!) as Partial<VariantResult>;
			if (typeof parsed.rewrite === "string") {
				return { rewrite: parsed.rewrite, rewrites: Array.isArray(parsed.rewrites) ? parsed.rewrites.map(String) : [parsed.rewrite], trace: parsed.trace ?? null };
			}
		} catch {
			/* keep looking up the output */
		}
	}
	const last = lines[lines.length - 1] ?? "";
	return { rewrite: parseExternResult(last) as string, rewrites: [], trace: null };
}

export { randomUUID as benchRunId };
