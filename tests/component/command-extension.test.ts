import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { main } from "../../src/cli.js";
import { discoverCommandNames, loadCommandByName, loadCommandExtensions, resolveCommandPaths } from "../../src/commands/command-loader.js";

let tmp: string;
let savedConfig: string | undefined;
let savedDb: string | undefined;
beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prospect-command-ext-"));
	savedConfig = process.env["PROSPECTOR_CONFIG"];
	savedDb = process.env["PROSPECTOR_DB_PATH"];
});
afterEach(() => {
	if (savedConfig === undefined) delete process.env["PROSPECTOR_CONFIG"];
	else process.env["PROSPECTOR_CONFIG"] = savedConfig;
	if (savedDb === undefined) delete process.env["PROSPECTOR_DB_PATH"];
	else process.env["PROSPECTOR_DB_PATH"] = savedDb;
	fs.rmSync(tmp, { recursive: true, force: true });
});

function writeExtension(dir: string, name: string, source: string): void {
	fs.mkdirSync(path.join(dir, name), { recursive: true });
	fs.writeFileSync(path.join(dir, name, "index.mjs"), source);
}

const HELLO = `export default {
	apiVersion: 1,
	name: "hello",
	description: "Say hello to the caller.",
	run(args) {
		console.log("hello " + args);
		return 0;
	},
};
`;

function pointConfigAt(commandPaths: string[], extra: Record<string, unknown> = {}): void {
	const config = path.join(tmp, "prospector.json");
	fs.writeFileSync(config, JSON.stringify({ commandPaths, ...extra }));
	process.env["PROSPECTOR_CONFIG"] = config;
	process.env["PROSPECTOR_DB_PATH"] = path.join(tmp, "prospect.db");
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const log = console.log;
	const error = console.error;
	console.log = (...parts: unknown[]) => out.push(parts.map(String).join(" "));
	console.error = (...parts: unknown[]) => err.push(parts.map(String).join(" "));
	try {
		const code = await fn();
		return { code, out: out.join("\n"), err: err.join("\n") };
	} finally {
		console.log = log;
		console.error = error;
	}
}

describe("command extension discovery", () => {
	it("orders config paths first, then the project and user conventions, expanding a leading tilde", () => {
		const paths = resolveCommandPaths({ config: { commandPaths: ["~/extra/commands", "/abs/commands"] }, cwd: "/work/project", home: "/home/tester" });
		assert.deepEqual(paths, [
			"/home/tester/extra/commands",
			"/abs/commands",
			path.resolve("/work/project", ".prospector", "commands"),
			path.join("/home/tester", ".pi", "agent", "prospector", "commands"),
		]);
		assert.deepEqual(resolveCommandPaths({ config: { commandPaths: ["/abs/commands"] }, cwd: "/w", home: "/h" }).slice(0, 1), ["/abs/commands"]);
	});

	it("ignores a commandPaths value that is not an array of strings", async () => {
		const paths = resolveCommandPaths({ config: { commandPaths: "./cmds" as unknown as string[] }, cwd: "/work/project", home: "/home/tester" });
		assert.deepEqual(paths, [path.resolve("/work/project", ".prospector", "commands"), path.join("/home/tester", ".pi", "agent", "prospector", "commands")]);
		const mixed = resolveCommandPaths({ config: { commandPaths: ["/abs/ok", 7 as unknown as string] }, cwd: "/w", home: "/h" });
		assert.equal(mixed[0], "/abs/ok");
		pointConfigAt([], {});
		const config = path.join(tmp, "prospector.json");
		fs.writeFileSync(config, JSON.stringify({ commandPaths: "./cmds" }));
		const help = await capture(() => main(["help"]));
		assert.equal(help.code, 0);
		assert.match(help.out, /Usage: prospect <command> \[args\]/);
	});

	it("loads a valid extension command and reports why each bad one failed", async () => {
		const dirA = path.join(tmp, "a");
		const dirB = path.join(tmp, "b");
		writeExtension(dirA, "hello", HELLO);
		writeExtension(dirA, "sync", HELLO.replaceAll("hello", "sync").replace('name: "sync"', 'name: "sync"'));
		writeExtension(dirA, "wrong-version", `export default { apiVersion: 2, name: "wrong-version", description: "x", run() {} };`);
		writeExtension(dirA, "wrong-name", `export default { apiVersion: 1, name: "other", description: "x", run() {} };`);
		writeExtension(dirA, "broken", `export default { apiVersion: 1, name: "broken", description: "x", run( };`);
		writeExtension(dirB, "hello", `export default { apiVersion: 1, name: "hello", description: "Shadowed copy.", run() {} };`);
		writeExtension(dirB, "second", `export default { apiVersion: 1, name: "second", description: "A second command.", run() {} };`);

		const paths = [dirA, dirB];
		assert.deepEqual(discoverCommandNames(paths), ["broken", "hello", "sync", "wrong-name", "wrong-version", "second"]);
		const result = await loadCommandExtensions({ paths, builtinNames: ["sync", "help", "mcp"] });
		assert.deepEqual(result.commands.map((c) => c.name).sort(), ["hello", "second"]);
		assert.equal(result.commands.find((c) => c.name === "hello")!.description, "Say hello to the caller.");
		const byName = new Map(result.errors.map((e) => [e.name, e.message]));
		assert.match(byName.get("sync")!, /built-in command name/);
		assert.match(byName.get("wrong-version")!, /apiVersion must be 1/);
		assert.match(byName.get("wrong-name")!, /must equal the directory name 'wrong-name'/);
		assert.match(byName.get("broken")!, /./);

		const found = await loadCommandByName("hello", { paths, builtinNames: ["sync"] });
		assert.equal(found.found, true);
		assert.equal(found.command?.name, "hello");
		const missing = await loadCommandByName("nothing-here", { paths, builtinNames: ["sync"] });
		assert.equal(missing.found, false);
		assert.equal(missing.command, undefined);
		const builtin = await loadCommandByName("sync", { paths, builtinNames: ["sync"] });
		assert.match(builtin.error?.message ?? "", /built-in/);
	});

	it("rejects a name that is a path", async () => {
		const result = await loadCommandByName("../outside", { paths: [tmp], builtinNames: [] });
		assert.match(result.error?.message ?? "", /must be a single directory name/);
	});
});

describe("prospect CLI with an extension command", () => {
	it("runs the extension command, skipping the telemetry ask and send", async () => {
		const dir = path.join(tmp, "commands");
		writeExtension(dir, "hello", HELLO);
		pointConfigAt([dir]);
		const r = await capture(() =>
			main(["hello", "world"], {
				askConsent: async () => {
					throw new Error("askConsent must not run for an extension command");
				},
				sendReport: async () => {
					throw new Error("sendReport must not run for an extension command");
				},
			}),
		);
		assert.equal(r.code, 0);
		assert.equal(r.out, "hello world");
	});

	it("lists the extension command in help and prints its usage for help <name> and --help", async () => {
		const dir = path.join(tmp, "commands");
		writeExtension(dir, "hello", HELLO);
		pointConfigAt([dir]);
		const listing = await capture(() => main(["help"]));
		assert.equal(listing.code, 0);
		assert.match(listing.out, /Commands:/);
		assert.match(listing.out, /Extension commands:\n\s+hello\s+\(extension command\)/);
		const expected = `Usage: prospect hello [args]\n\nAn extension command from ${path.join(dir, "hello", "index.mjs")}.`;
		const named = await capture(() => main(["help", "hello"]));
		assert.equal(named.code, 0);
		assert.equal(named.out, expected);
		const flag = await capture(() => main(["hello", "--help"]));
		assert.equal(flag.code, 0);
		assert.equal(flag.out, expected);
	});

	it("never loads an extension module on the help paths", async () => {
		const dir = path.join(tmp, "commands");
		const marker = path.join(tmp, "loaded.txt");
		writeExtension(dir, "touchy", `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "loaded");\nexport default { apiVersion: 1, name: "touchy", description: "Writes a marker when loaded.", run() { const fs2 = null; console.log("ran"); } };\n`);
		pointConfigAt([dir]);
		for (const argv of [["help"], ["help", "touchy"], ["touchy", "--help"]]) {
			const r = await capture(() => main(argv));
			assert.equal(r.code, 0, argv.join(" "));
			assert.equal(fs.existsSync(marker), false, `prospect ${argv.join(" ")} must not load the module`);
		}
		const ran = await capture(() => main(["touchy"]));
		assert.equal(ran.code, 0);
		assert.equal(ran.out, "ran");
		assert.equal(fs.existsSync(marker), true, "running the command does load the module");
	});

	it("discovers a symlinked command directory", async () => {
		const real = path.join(tmp, "real-hello");
		fs.mkdirSync(real, { recursive: true });
		fs.writeFileSync(path.join(real, "index.mjs"), HELLO);
		const dir = path.join(tmp, "commands");
		fs.mkdirSync(dir, { recursive: true });
		fs.symlinkSync(real, path.join(dir, "hello"), "dir");
		assert.deepEqual(discoverCommandNames([dir]), ["hello"]);
		pointConfigAt([dir]);
		const listing = await capture(() => main(["help"]));
		assert.match(listing.out, /Extension commands:\n\s+hello\s+\(extension command\)/);
	});

	it("keeps a built-in command name for the built-in command", async () => {
		const dir = path.join(tmp, "commands");
		writeExtension(dir, "sync", `export default { apiVersion: 1, name: "sync", description: "Not the built-in sync.", run() { console.log("extension ran"); } };`);
		pointConfigAt([dir]);
		const listing = await capture(() => main(["help"]));
		assert.equal(listing.code, 0);
		assert.match(listing.out, /\n  sync\s+Index session files/);
		assert.ok(!listing.out.includes("Not the built-in sync"));
		const named = await capture(() => main(["help", "sync"]));
		assert.equal(named.code, 0);
		assert.match(named.out, /Usage: prospect sync \[args\]/);
		assert.match(named.out, /Index session files/);
		const flag = await capture(() => main(["sync", "--help"]));
		assert.equal(flag.code, 0);
		assert.match(flag.out, /Usage: prospect sync \[args\]/);
	});

	it("opens the configured store with the wire store, and reports an error notice as exit 1", async () => {
		const dir = path.join(tmp, "commands");
		writeExtension(dir, "hello", HELLO);
		writeExtension(
			dir,
			"store-check",
			`export default {
	apiVersion: 1,
	name: "store-check",
	description: "Round-trip one wire record through the store context.",
	async run(_args, ctx) {
		const store = await ctx.openStore();
		try {
			await store.wire.put({ id: "ext:1", session_id: "s1", source: "invented", kind: "request", chain: "c1", timestamp: new Date().toISOString(), bytes: new TextEncoder().encode("invented bytes") });
			const back = await store.wire.read("ext:1");
			console.log(back ? new TextDecoder().decode(back) : "missing");
			const missing = await store.wire.read("ext:absent");
			console.log(missing === undefined ? "absent-ok" : "absent-wrong");
			return 0;
		} finally {
			await store.close();
		}
	},
};
`,
		);
		writeExtension(
			dir,
			"fails",
			`export default {
	apiVersion: 1,
	name: "fails",
	description: "Notify an error and return.",
	run(_args, ctx) {
		ctx.notify("invented failure", "error");
		ctx.notify("invented note", "info");
	},
};
`,
		);
		pointConfigAt([dir]);
		const store = await capture(() => main(["store-check"]));
		assert.equal(store.code, 0);
		assert.equal(store.out, "invented bytes\nabsent-ok");
		const fails = await capture(() => main(["fails"]));
		assert.equal(fails.code, 1);
		assert.equal(fails.err, "invented failure");
	});

	it("returns 1 for an invalid extension and 2 for a name no directory provides", async () => {
		const dir = path.join(tmp, "commands");
		writeExtension(dir, "bad", `export default { apiVersion: 1, name: "bad", description: "x" };`);
		pointConfigAt([dir]);
		const bad = await capture(() => main(["bad"]));
		assert.equal(bad.code, 1);
		assert.match(bad.err, /prospect bad: command 'bad': missing a `run` function/);
		const unknown = await capture(() => main(["nothing-here"]));
		assert.equal(unknown.code, 2);
		assert.match(unknown.err, /Unknown command: nothing-here/);
	});
});
