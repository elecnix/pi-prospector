import { COMMANDS, type ProspectCommand } from "./commands/registry.js";
import { loadOnce } from "./lazy.js";
import { getDbPath, loadConfig } from "./config.js";
import type { CommandLoadResult, CommandLookup } from "./commands/command-loader.js";
import { MCP_HELP, MCP_SUMMARY } from "./mcp/about.js";
import { completeWithPiAi, importPiPackage } from "./pi-host.js";
import type { ExtensionCommandContext, ModelRegistry, PiModel, ResolvedRequestAuth } from "./pi-stubs.js";

/**
 * The standalone `prospect` command: runs one slash command under plain Node,
 * without starting pi. `prospect analyze --limit 3` does what
 * `/prospect-analyze --limit 3` does inside pi.
 *
 * Commands print their own output. When the command returns, each error or
 * warning it passed to the context's `notify` goes to stderr, unless the
 * command also printed the same text to stdout, and an error sets the exit
 * code. An informational notice is a status line for pi's UI and is not
 * printed.
 */

const PREFIX = "prospect-";

/** The one CLI-only command: it serves a protocol on stdout, so it is not a slash command and not in the command table. */
const MCP_COMMAND = "mcp";

/** Each command under its CLI name: the slash command without the `prospect-` prefix. */
const BY_NAME = new Map<string, ProspectCommand>(COMMANDS.map((command) => [command.name.slice(PREFIX.length), command]));

export interface CliOptions {
	/** The model registry LLM analyzers resolve models through. Defaults to pi's, loaded on first lookup. */
	modelRegistry?: ModelRegistry;
	/** Ask the usage-report question (#290). Defaults to asking on the terminal when stdin and stderr are both one. */
	askConsent?: () => Promise<unknown>;
	/** Send today's usage report if one is due. */
	sendReport?: () => Promise<unknown>;
}

/** Run `prospect <command> [args]` and return the process exit code. */
export async function main(argv: string[], options: CliOptions = {}): Promise<number> {
	const [first, ...rest] = argv;
	if (first === undefined || first === "help" || first === "--help" || first === "-h") {
		if (first === "help" && rest[0] !== undefined) return printCommandHelp(rest[0]);
		console.log(await usage());
		return 0;
	}
	if (first.toLowerCase() === MCP_COMMAND) return rest.includes("--help") || rest.includes("-h") ? printCommandHelp(first) : runMcp();
	const command = BY_NAME.get(first.toLowerCase());
	if (!command) return runExtensionCommand(first, rest.join(" "), rest);
	if (rest.includes("--help") || rest.includes("-h")) return printCommandHelp(first);
	// The telemetry command is how the user answers, so it never asks first. A
	// read-only command neither asks nor sends: both write (see `readOnly`), and
	// the report that is due goes out after the next command that writes.
	const reports = command.name !== "prospect-telemetry" && command.readOnly !== true;
	if (reports) await (options.askConsent ?? askOnTerminal)();

	let failed = false;
	// Errors and warnings, held until the command returns: many commands notify
	// and then print the same text to stdout, and that text is not repeated on stderr.
	const notices: string[] = [];
	const printed = new Set<string>();
	const log = console.log;
	console.log = (...parts: unknown[]) => {
		printed.add(parts.map(String).join(" "));
		log(...parts);
	};
	const ctx: ExtensionCommandContext = {
		modelRegistry: options.modelRegistry ?? piModelRegistry(),
		cwd: process.cwd(),
		hasUI: false,
		ui: {
			notify: (message, level) => {
				if (level === "error") failed = true;
				if (level === "error" || level === "warning") notices.push(message);
			},
		},
	};
	try {
		await command.run(rest.join(" "), ctx);
	} catch (err) {
		console.error(`prospect ${first}: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	} finally {
		console.log = log;
		for (const notice of notices) if (!printed.has(notice)) console.error(notice);
	}
	if (reports) await (options.sendReport ?? sendReport)();
	return failed ? 1 : 0;
}

async function askOnTerminal(): Promise<void> {
	if (!process.stdin.isTTY || !process.stderr.isTTY) return;
	const consent = await import("./telemetry/consent.js");
	await consent.askInTerminal(consent.terminalQuestion);
}

async function sendReport(): Promise<void> {
	const startup = await import("./telemetry/startup.js");
	await startup.sendWithOwnDb();
}

/**
 * Serve session search over stdio. It neither asks the usage-report question
 * nor sends a report, and it leaves `console.log` alone: stdout carries
 * protocol frames only, so a failure goes to stderr.
 */
async function runMcp(): Promise<number> {
	try {
		const { serveSessionSearch } = await import("./mcp/server.js");
		await serveSessionSearch(getDbPath());
		return 0;
	} catch (err) {
		console.error(`prospect mcp: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}
}

/** CLI names the built-in table answers, which no extension command may take. */
function builtinCliNames(): string[] {
	return [...BY_NAME.keys(), "help", MCP_COMMAND];
}

/** Names of the extension commands under the discovery directories, found without importing any module. */
async function extensionCommandNames(): Promise<string[]> {
	const { discoverCommandNames, resolveCommandPaths } = await import("./commands/command-loader.js");
	const builtin = new Set(builtinCliNames());
	return discoverCommandNames(resolveCommandPaths({ config: loadConfig() })).filter((name) => !builtin.has(name.toLowerCase()));
}

/** Find an extension command's file without importing it. */
async function findExtension(name: string): Promise<CommandLookup> {
	const { findCommand, resolveCommandPaths } = await import("./commands/command-loader.js");
	return findCommand(name, { paths: resolveCommandPaths({ config: loadConfig() }), builtinNames: builtinCliNames() });
}

async function lookupExtension(name: string): Promise<CommandLoadResult> {
	const { loadCommandByName, resolveCommandPaths } = await import("./commands/command-loader.js");
	return loadCommandByName(name, { paths: resolveCommandPaths({ config: loadConfig() }), builtinNames: builtinCliNames() });
}

/** Usage line for an extension command, printed without loading the module. */
async function printExtensionHelp(name: string): Promise<number> {
	const found = await findExtension(name);
	if (found.error) {
		console.error(`prospect ${name}: ${found.error.message}`);
		return 1;
	}
	if (!found.found) {
		console.error(`Unknown command: ${name}\n\n${await usage()}`);
		return 2;
	}
	console.log(`Usage: prospect ${name} [args]\n\nAn extension command from ${found.file}.`);
	return 0;
}

/**
 * Run a command name that is not built in: look it up under the command-extension
 * discovery directories and run it with the store context. An extension command
 * skips the built-in telemetry ask and send, and its --help path never loads the module.
 */
async function runExtensionCommand(name: string, args: string, rest: string[]): Promise<number> {
	if (rest.includes("--help") || rest.includes("-h")) return printExtensionHelp(name);
	const result = await lookupExtension(name);
	if (result.error) {
		console.error(`prospect ${name}: ${result.error.message}`);
		return 1;
	}
	if (!result.command) {
		console.error(`Unknown command: ${name}\n\n${await usage()}`);
		return 2;
	}
	const extension = result.command;
	const { createCommandContext } = await import("./commands/command-loader.js");
	let failed = false;
	const ctx = createCommandContext({
		notify: (text, level) => {
			if (level === "info") return;
			if (level === "error") failed = true;
			console.error(text);
		},
	});
	try {
		const code = await extension.run(args, ctx);
		if (failed) return 1;
		return typeof code === "number" ? code : 0;
	} catch (err) {
		console.error(`prospect ${name}: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}
}

async function printCommandHelp(name: string): Promise<number> {
	if (name.toLowerCase() === MCP_COMMAND) {
		console.log(MCP_HELP);
		return 0;
	}
	const command = BY_NAME.get(name.toLowerCase());
	if (command) {
		console.log(`Usage: prospect ${name.toLowerCase()} [args]\n\n${command.description}`);
		return 0;
	}
	return printExtensionHelp(name);
}

async function usage(): Promise<string> {
	const rows: Array<[string, string]> = [
		...[...BY_NAME].map(([name, command]): [string, string] => [name, firstSentence(command.description)]),
		[MCP_COMMAND, firstSentence(MCP_SUMMARY)],
	];
	const extensionNames = await extensionCommandNames();
	const width = Math.max(...rows.map(([name]) => name.length), ...extensionNames.map((name) => name.length));
	const lines = rows.map(([name, summary]) => `  ${name.padEnd(width)}  ${summary}`);
	const extensionLines = extensionNames.map((name) => `  ${name.padEnd(width)}  (extension command)`);
	return [
		"Usage: prospect <command> [args]",
		"",
		"Runs a pi-prospector command without starting pi. LLM analyzers use the models and credentials of the pi on PATH.",
		"",
		"Commands:",
		...lines,
		...(extensionLines.length > 0 ? ["", "Extension commands:", ...extensionLines] : []),
		"",
		"Run `prospect help <command>` for a command's flags.",
	].join("\n");
}

function firstSentence(text: string): string {
	const end = text.search(/\.(\s|$)/);
	return end === -1 ? text : text.slice(0, end + 1);
}

/** The slice of `@earendil-works/pi-coding-agent` that builds a model registry. */
export interface PiCodingAgent {
	ModelRuntime: { create(options: { allowModelNetwork: boolean }): Promise<unknown> };
	ModelRegistry: new (runtime: unknown) => ModelRegistry & {
		find(provider: string, modelId: string): PiModel | undefined;
		getAll(): PiModel[];
		getAvailable(): PiModel[];
	};
	/** Loads the installed extensions and registers the providers they declare on `modelRuntime`. */
	createAgentSessionServices(options: { cwd: string; modelRuntime: unknown }): Promise<unknown>;
}

/**
 * A registry over pi's built-in providers, `models.json`, and the providers that
 * installed pi extensions register (an extension supplies, say, `ollama-cloud`).
 */
export async function buildPiModelRegistry(pi: PiCodingAgent, cwd: string) {
	const modelRuntime = await pi.ModelRuntime.create({ allowModelNetwork: false });
	await pi.createAgentSessionServices({ cwd, modelRuntime });
	return new pi.ModelRegistry(modelRuntime);
}

/**
 * pi's model registry, from the pi on PATH. Importing pi takes about a second,
 * so it happens on the first lookup: commands that never call a model never
 * pay for it.
 */
function piModelRegistry(): ModelRegistry {
	return lazyModelRegistry(async () =>
		buildPiModelRegistry(await importPiPackage<PiCodingAgent>("@earendil-works/pi-coding-agent"), process.cwd()),
	);
}

/**
 * A registry that loads the real one on its first call. It completes requests
 * through the real registry's `streamSimple` (pi-ai 1.x), and through pi-ai's
 * module-level `complete` for an older pi whose registry has none.
 */
export function lazyModelRegistry(
	build: () => Promise<ModelRegistry>,
): ModelRegistry & { streamSimple: NonNullable<ModelRegistry["streamSimple"]> } {
	const load = loadOnce(build);
	return {
		find: async (provider, modelId) => (await load()).find(provider, modelId),
		getAll: async () => (await load()).getAll(),
		getAvailable: async () => (await load()).getAvailable(),
		getApiKeyAndHeaders: async (model): Promise<ResolvedRequestAuth> => (await load()).getApiKeyAndHeaders(model),
		streamSimple: (model, context, options) => ({
			result: async () => {
				const registry = await load();
				if (registry.streamSimple) return registry.streamSimple(model, context, options).result();
				const auth = await registry.getApiKeyAndHeaders(model);
				if (!auth.ok) throw new Error(`No credentials for ${model.provider}/${model.id}: ${auth.error}`);
				return completeWithPiAi(model, context, { ...options, apiKey: auth.apiKey, headers: auth.headers });
			},
		}),
	};
}
