/**
 * Command-extension loader — discovery, dynamic import and validation.
 *
 * Besides the built-in commands of `src/commands/registry.ts`, the standalone
 * `prospect` CLI looks a command name up under the discovery directories: config
 * `commandPaths`, the project-local `./.prospector/commands`, and
 * `~/.pi/agent/prospector/commands`. Each directory `<name>` holds
 * `index.{ts,js,mjs}`, whose default export describes one command.
 *
 * A command extension never replaces a built-in name, and pi loads only
 * `src/index.ts`, so extensions run through the `prospect` CLI and add nothing
 * to pi's startup graph. Discovery collects failures beside the commands that
 * loaded, the same way the session-source loader does; the file lookup and the
 * name check come from `src/sync/source-loader.ts`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { getDbPath, loadConfig } from "../config.js";
import { openAsyncDatabase, type AsyncDatabase } from "../db/async-db.js";
import { migrate } from "../db/schema.js";
import type { WireRecordInsert } from "../db/wire-queries.js";
import { putWireRecord, readWireRecord } from "../sync/wire-store.js";
import { EXTENSION_FILE_NAMES, findExtensionFile, invalidExtensionName } from "../sync/source-loader.js";
import type { ProspectorConfig } from "../types.js";

/** The interface version this loader understands; a module built for another one is rejected. */
export const COMMAND_API_VERSION = 1;

/** The wire store of the configured database, as an extension sees it. */
export interface CommandWireStore {
	put(rec: WireRecordInsert): Promise<void>;
	read(id: string): Promise<Buffer | undefined>;
}

/** The store an extension works in: the configured database after core migrate, with its wire store. */
export interface CommandStore {
	db: AsyncDatabase;
	wire: CommandWireStore;
	close(): Promise<void>;
}

/** What pi-prospector hands a command extension on every run. */
export interface CommandContext {
	openStore(): Promise<CommandStore>;
	notify(text: string, level: "info" | "warning" | "error"): void;
}

/** What a `<name>/index.{ts,js,mjs}` module default-exports. */
export interface ProspectCommandExtension {
	apiVersion: typeof COMMAND_API_VERSION;
	/** The CLI command name; must equal the directory name. */
	name: string;
	description: string;
	run(args: string, ctx: CommandContext): Promise<number | void> | number | void;
}

/** A load failure tied to the command name (and, when known, the file) that produced it. */
export interface CommandLoadError {
	name: string;
	file?: string;
	message: string;
}

export interface CommandDiscovery {
	commands: ProspectCommandExtension[];
	errors: CommandLoadError[];
}

export interface CommandLoadResult {
	found: boolean;
	command?: ProspectCommandExtension;
	error?: CommandLoadError;
}

export interface ResolveCommandPathsInput {
	config?: Pick<ProspectorConfig, "commandPaths">;
	cwd?: string;
	home?: string;
}

export interface LoadCommandOptions {
	/** Directories to search for `<name>/index.{ts,js,mjs}`, in precedence order. */
	paths: string[];
	/** CLI names of the built-in commands; an extension cannot take one. */
	builtinNames?: string[];
}

/** Precedence-ordered discovery directories: config paths, then the project dir, then the user dir. */
export function resolveCommandPaths(input: ResolveCommandPathsInput = {}): string[] {
	const home = input.home ?? os.homedir();
	const cwd = input.cwd ?? process.cwd();
	const raw = input.config?.commandPaths;
	// A config value that is not an array of strings is ignored, so a malformed config never breaks help.
	const configured = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : [];
	const expanded = configured.map((p) => p.replace(/^~/, home));
	const ordered = [...expanded, path.resolve(cwd, ".prospector", "commands"), path.join(home, ".pi", "agent", "prospector", "commands")];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const p of ordered) {
		if (seen.has(p)) continue;
		seen.add(p);
		out.push(p);
	}
	return out;
}

/** The command names found under the discovery directories, first occurrence first. */
export function discoverCommandNames(paths: string[]): string[] {
	const names: string[] = [];
	for (const dir of paths) {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (names.includes(entry.name)) continue;
			// Stat the entry so a symlinked command directory is found as well as a plain one.
			let isDirectory = false;
			try {
				isDirectory = fs.statSync(path.join(dir, entry.name)).isDirectory();
			} catch {
				isDirectory = false;
			}
			if (!isDirectory) continue;
			if (findExtensionFile([dir], entry.name) !== undefined) names.push(entry.name);
		}
	}
	return names;
}

/** Dynamically import a command module with an mtime cache-busting query. */
async function importCommand(file: string): Promise<unknown> {
	const mtime = fs.statSync(file).mtimeMs;
	const url = `${pathToFileURL(file).href}?v=${mtime}`;
	const mod = (await import(url)) as { default?: unknown };
	return mod.default;
}

function validateCommand(candidate: unknown, directoryName: string): { command?: ProspectCommandExtension; message?: string } {
	if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
		return { message: "module must default-export a command object with apiVersion, name, description and run" };
	}
	const c = candidate as Record<string, unknown>;
	if (c["apiVersion"] !== COMMAND_API_VERSION) return { message: `apiVersion must be ${COMMAND_API_VERSION}` };
	if (typeof c["name"] !== "string" || c["name"] !== directoryName) return { message: `name must equal the directory name '${directoryName}'` };
	if (typeof c["description"] !== "string" || c["description"].length === 0) return { message: "missing or empty `description`" };
	if (typeof c["run"] !== "function") return { message: "missing a `run` function" };
	return { command: candidate as ProspectCommandExtension };
}

async function loadOne(name: string, directoryName: string, opts: LoadCommandOptions): Promise<CommandLoadResult> {
	const bad = invalidExtensionName(directoryName);
	if (bad) return { found: false, error: { name, message: `command ${bad}` } };
	const builtin = new Set((opts.builtinNames ?? []).map((n) => n.toLowerCase()));
	if (builtin.has(name.toLowerCase())) return { found: false, error: { name, message: `command '${name}' is a built-in command name` } };
	const file = findExtensionFile(opts.paths, directoryName);
	if (!file) return { found: false };
	let exported: unknown;
	try {
		exported = await importCommand(file);
	} catch (err) {
		return { found: true, error: { name, file, message: err instanceof Error ? err.message : String(err) } };
	}
	const checked = validateCommand(exported, directoryName);
	if (checked.message !== undefined) return { found: true, error: { name, file, message: `command '${name}': ${checked.message}` } };
	return { found: true, command: checked.command, };
}

/** Every command under the discovery directories, with one error per command that failed to load. */
export async function loadCommandExtensions(opts: LoadCommandOptions): Promise<CommandDiscovery> {
	const commands: ProspectCommandExtension[] = [];
	const errors: CommandLoadError[] = [];
	const builtin = new Set((opts.builtinNames ?? []).map((n) => n.toLowerCase()));
	for (const dirName of discoverCommandNames(opts.paths)) {
		if (builtin.has(dirName.toLowerCase())) {
			errors.push({ name: dirName, file: findExtensionFile(opts.paths, dirName), message: `command '${dirName}' is a built-in command name` });
			continue;
		}
		const result = await loadOne(dirName, dirName, opts);
		if (result.error) errors.push(result.error);
		else if (result.command) commands.push(result.command);
	}
	return { commands, errors };
}

export interface CommandLookup {
	found: boolean;
	file?: string;
	error?: CommandLoadError;
}

/** Look a command name up without importing its module, so help output executes no code. */
export function findCommand(name: string, opts: LoadCommandOptions): CommandLookup {
	const bad = invalidExtensionName(name);
	if (bad) return { found: false, error: { name, message: `command ${bad}` } };
	const builtin = new Set((opts.builtinNames ?? []).map((n) => n.toLowerCase()));
	if (builtin.has(name.toLowerCase())) return { found: false, error: { name, message: `command '${name}' is a built-in command name` } };
	const file = findExtensionFile(opts.paths, name);
	if (!file) return { found: false };
	return { found: true, file };
}

/** Look one command up by the name typed on the CLI. A name that matches no directory reports `found: false`. */
export async function loadCommandByName(name: string, opts: LoadCommandOptions): Promise<CommandLoadResult> {
	return loadOne(name, name, opts);
}

/** The context the CLI passes to an extension: the configured database, its wire store and a notice channel. */
export function createCommandContext(options: { notify: (text: string, level: "info" | "warning" | "error") => void }): CommandContext {
	return {
		notify: options.notify,
		async openStore(): Promise<CommandStore> {
			const db = openAsyncDatabase(getDbPath(loadConfig()));
			try {
				await migrate(db);
			} catch (err) {
				await db.close();
				throw err;
			}
			return {
				db,
				wire: {
					async put(rec: WireRecordInsert): Promise<void> {
						await putWireRecord(db, rec);
					},
					async read(id: string): Promise<Buffer | undefined> {
						return readWireRecord(db, id);
					},
				},
				async close(): Promise<void> {
					await db.close();
				},
			};
		},
	};
}

// Kept for tools that read the file names this loader accepts.
export const COMMAND_FILE_NAMES = EXTENSION_FILE_NAMES;
