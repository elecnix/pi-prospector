import { main } from "../../src/cli.js";
import type { ModelRegistry } from "../../src/pi-stubs.js";

/** A model registry that fails every lookup, so a command that reached for a model fails its test. */
export const noModels: ModelRegistry = {
	find: () => {
		throw new Error("no model lookups in this test");
	},
	getAll: () => [],
	getAvailable: () => [],
	getApiKeyAndHeaders: async () => ({ ok: false, error: "no creds in test" }),
};

/** Run the standalone `prospect` command in this process and return its exit code and console output. */
export async function capture(argv: string[]): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const log = console.log;
	const error = console.error;
	console.log = (...parts: unknown[]) => void out.push(parts.join(" "));
	console.error = (...parts: unknown[]) => void err.push(parts.join(" "));
	try {
		const code = await main(argv, { modelRegistry: noModels });
		return { code, out: out.join("\n"), err: err.join("\n") };
	} finally {
		console.log = log;
		console.error = error;
	}
}
