import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { CommandVariantRunner, parseRunnerOutput } from "../../src/bench/command-runner.js";
import { ValeCli } from "../../src/bench/vale.js";
import type { VariantContext, VariantSpec } from "../../src/bench/variant-runner.js";

let tmp: string;
beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bench-variant-"));
});
afterEach(() => {
	fs.rmSync(tmp, { recursive: true, force: true });
});

/**
 * A stand-in variant tool: parses `run -bind PROGRAM ARG... -- MODULE.OP ARG FILE...`,
 * starts the bound host command, sends one qualified model_call extern line and one
 * qualified vale_check line, reads both result lines, and prints the variant result
 * as JSON.
 */
const FAKE_TOOL = `import { spawn } from "node:child_process";
import * as fs from "node:fs";
const args = process.argv.slice(2);
const dash = args.indexOf("--");
const hostProgram = args[2];
const hostArgs = args.slice(3, dash);
const arg = JSON.parse(fs.readFileSync(args[dash + 2], "utf8"));
const host = spawn(hostProgram, hostArgs, { stdio: ["pipe", "pipe", "inherit"] });
let buf = "";
const lines = [];
host.stdout.setEncoding("utf8").on("data", (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) { lines.push(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
  if (lines.length >= 2) {
    const model = JSON.parse(lines[0]);
    const vale = JSON.parse(lines[1]);
    host.stdin.end();
    console.log(JSON.stringify({ rewrite: model.result.text, rewrites: [model.result.text], trace: { vale: vale.result.passed, text: arg.text } }));
    process.exit(0);
  }
});
host.stdin.write(JSON.stringify({ extern: "Variant.model_call", arg: { modelId: "m1", system: "S", staticInstructions: "I", text: arg.text, draw: 0 } }) + "\\n");
host.stdin.write(JSON.stringify({ extern: "Variant.vale_check", arg: { text: arg.text } }) + "\\n");
`;

const VARIANT: VariantSpec = { name: "v-test", axes: {}, file: "v-test.program", writerModel: "m1", systemPrompt: "S", staticInstructions: "I", draws: 1, params: {} };

describe("CommandVariantRunner", () => {
	it("answers a variant's qualified model_call and vale_check externs through the host bridge", async () => {
		const fake = path.join(tmp, "fake-tool.mjs");
		fs.writeFileSync(fake, FAKE_TOOL);
		const bin = path.join(tmp, "variant-tool");
		fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
		fs.chmodSync(bin, 0o755);
		const runner = new CommandVariantRunner({ bin, bindFlag: "-bind", moduleOp: "Variant.run", variantDir: tmp });
		const calls: unknown[] = [];
		const ctx: VariantContext = {
			variant: VARIANT,
			text: "An invented text that is long enough for a test.",
			textSha256: "sha",
			checkVale: async (t) => ({ passed: !t.includes("bad"), errors: 0, warnings: 0, suggestions: 0, totalAlerts: 0, byRule: {} }),
			callModel: async (req) => {
				calls.push(req);
				return { text: req.text.replace("bad ", ""), status: "ok", error: null };
			},
		};
		const out = await runner.run(ctx);
		assert.equal(out.rewrite, "An invented text that is long enough for a test.");
		assert.equal(calls.length, 1);
		assert.equal((out.trace as { vale: boolean }).vale, true);
	});

	it("answers a tool that closes the host's stdin before it reads the replies", async () => {
		const early = path.join(tmp, "early-close-tool.mjs");
		fs.writeFileSync(
			early,
			`import { spawn } from "node:child_process";\n` +
				`import * as fs from "node:fs";\n` +
				`const args = process.argv.slice(2);\n` +
				`const dash = args.indexOf("--");\n` +
				`const host = spawn(args[2], args.slice(3, dash), { stdio: ["pipe", "pipe", "inherit"] });\n` +
				`host.stdin.write(JSON.stringify({ extern: "Variant.model_call", arg: { modelId: "m1", system: "S", staticInstructions: "I", text: "Hello.", draw: 0 } }) + "\\n");\n` +
				`host.stdin.write(JSON.stringify({ extern: "Variant.vale_check", arg: { text: "Hello." } }) + "\\n");\n` +
				`host.stdin.end();\n` +
				`let buf = ""; const lines = [];\n` +
				`host.stdout.setEncoding("utf8").on("data", (c) => { buf += c; let nl; while ((nl = buf.indexOf("\\n")) >= 0) { lines.push(buf.slice(0, nl)); buf = buf.slice(nl + 1); } if (lines.length >= 2) { console.log(JSON.stringify({ rewrite: JSON.parse(lines[0]).result.text, rewrites: [], trace: null })); process.exit(0); } });\n`,
		);
		const bin = path.join(tmp, "early-close-tool");
		fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${early}" "$@"\n`);
		fs.chmodSync(bin, 0o755);
		const runner = new CommandVariantRunner({ bin, bindFlag: "-bind", moduleOp: "Variant.run", variantDir: tmp, timeoutMs: 5000 });
		const ctx: VariantContext = {
			variant: VARIANT,
			text: "Hello.",
			textSha256: "sha",
			checkVale: async () => ({ passed: true, errors: 0, warnings: 0, suggestions: 0, totalAlerts: 0, byRule: {} }),
			callModel: async (r) => ({ text: `${r.text} rewritten`, status: "ok", error: null }),
		};
		const out = await runner.run(ctx);
		assert.equal(out.rewrite, "Hello. rewritten");
	});

	it("matches extern names with or without a module prefix", async () => {
		const { matchesExtern } = await import("../../src/bench/command-runner.js");
		assert.equal(matchesExtern("Variant.model_call", "model_call"), true);
		assert.equal(matchesExtern("model_call", "model_call"), true);
		assert.equal(matchesExtern("model.call", "model_call"), false, "a different operation name stays unknown");
		assert.equal(matchesExtern("Variant.model_call_extra", "model_call"), false);
		assert.equal(matchesExtern("Bench.vale_check", "vale_check"), true);
		assert.equal(matchesExtern("Bench.other", "model_call"), false);
	});

	it("kills a variant tool that hangs past its timeout together with the child it spawned", async () => {
		const pidfile = path.join(tmp, "child.pid");
		const hang = path.join(tmp, "hang-tool.mjs");
		fs.writeFileSync(
			hang,
			`import { spawn } from "node:child_process";\n` +
				`import * as fs from "node:fs";\n` +
				`const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "inherit"] });\n` +
				`fs.writeFileSync(process.argv[process.argv.length - 1], String(child.pid));\n` +
				`setInterval(() => {}, 1000);\n`,
		);
		const bin = path.join(tmp, "hang-tool");
		fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${hang}" "$@" "${pidfile}"\n`);
		fs.chmodSync(bin, 0o755);
		// The hang tool ignores its arguments, so the pidfile path is passed as an extra last argument.
		const runner = new CommandVariantRunner({ bin, bindFlag: "-bind", moduleOp: "Variant.run", variantDir: tmp, timeoutMs: 300 });
		const ctx: VariantContext = {
			variant: VARIANT,
			text: "An invented text long enough for the test.",
			textSha256: "sha",
			checkVale: async () => ({ passed: true, errors: 0, warnings: 0, suggestions: 0, totalAlerts: 0, byRule: {} }),
			callModel: async () => ({ text: "x", status: "ok", error: null }),
		};
		const started = Date.now();
		await assert.rejects(() => runner.run(ctx), /variant tool timed out after 300 ms/);
		assert.ok(Date.now() - started < 5000, "the timeout settles the run without waiting for the hung child");
		// The spawned child held the bench's stderr pipe open; the process-group kill must have ended it.
		const pid = Number(fs.readFileSync(pidfile, "utf8"));
		let alive = true;
		for (let i = 0; i < 40 && alive; i++) {
			await new Promise((r) => setTimeout(r, 25));
			try {
				process.kill(pid, 0);
			} catch {
				alive = false;
			}
		}
		assert.equal(alive, false, "the child the tool spawned must be killed too");
	});

	it("rejects a vale run that exits non-zero even when its stdout parses as JSON", async () => {
		const bin = path.join(tmp, "bad-vale");
		fs.writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\necho '{}'\nexit 2\n`);
		fs.chmodSync(bin, 0o755);
		const cli = new ValeCli({ configPath: path.join(tmp, "unused.vale.ini"), bin });
		await assert.rejects(() => cli.check("An invented sentence for the test."), /vale failed \(exit 2\)/);
	});

	it("turns a vale process that exits before reading its input into a rejection, not an uncaught EPIPE", async () => {
		const bin = path.join(tmp, "exit-early-vale");
		fs.writeFileSync(bin, "#!/bin/sh\nexit 3\n");
		fs.chmodSync(bin, 0o755);
		const cli = new ValeCli({ configPath: path.join(tmp, "unused.vale.ini"), bin });
		await assert.rejects(() => cli.check("An invented sentence long enough to fill the pipe many times over. ".repeat(200)), /vale returned no output/);
	});

	it("parses the last JSON result line and refuses output without one", () => {
		const parsed = parseRunnerOutput('noise\n{"rewrite":"fixed text","rewrites":["fixed text"],"trace":{}}\n');
		assert.equal(parsed.rewrite, "fixed text");
		assert.deepEqual(parsed.rewrites, ["fixed text"]);
		assert.throws(() => parseRunnerOutput("not json"));
	});
});
