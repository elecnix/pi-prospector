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

	it("matches extern names with or without a module prefix", async () => {
		const { matchesExtern } = await import("../../src/bench/command-runner.js");
		assert.equal(matchesExtern("Variant.model_call", "model_call"), true);
		assert.equal(matchesExtern("model_call", "model_call"), true);
		assert.equal(matchesExtern("model.call", "model_call"), true);
		assert.equal(matchesExtern("Bench.vale_check", "vale_check"), true);
		assert.equal(matchesExtern("Bench.other", "model_call"), false);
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
