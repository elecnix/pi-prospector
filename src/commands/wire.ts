/**
 * `prospect wire`: read the wire store, the request and response bodies a source
 * recorded beside its sessions (`src/sync/wire-store.ts`).
 *
 *   prospect wire stats [--source <tag>]           bodies, their raw size, and what the store spends on them
 *   prospect wire get <id> [--out <file>]           the recorded bytes of one body, to a file or standard output
 *   prospect wire verify [--source <tag>] [--since <iso>]   rebuild every body and check it against its SHA-256
 *
 * Reads only: the index opens read-only, and nothing is written to it.
 */

import * as fs from "node:fs";
import { Type, type Static } from "typebox";
import type { ExtensionCommandContext } from "../pi-stubs.js";
import type { AsyncDatabase } from "../db/async-db.js";
import { withReadOnlyIndex } from "../db/read-only.js";
import { wireRecordIds, wireStats, type WireStats } from "../db/wire-queries.js";
import { readWireRecord } from "../sync/wire-store.js";

// ─────────────────────────── arguments ───────────────────────────

export const WireQuery = Type.Union([
	Type.Object({ action: Type.Literal("stats"), source: Type.Optional(Type.String()) }),
	Type.Object({ action: Type.Literal("get"), id: Type.String(), out: Type.Optional(Type.String()) }),
	Type.Object({ action: Type.Literal("verify"), source: Type.Optional(Type.String()), since: Type.Optional(Type.String()) }),
]);
export type WireQuery = Static<typeof WireQuery>;

export function wireUsage(): string {
	return [
		"Usage: prospect wire stats [--source <tag>]",
		"       prospect wire get <id> [--out <file>]",
		"       prospect wire verify [--source <tag>] [--since <iso time>]",
	].join("\n");
}

/** Parse `prospect wire` arguments. Throws an Error with a user-facing message on malformed input. */
export function parseWireArgs(args: string): WireQuery {
	const toks = (args ?? "").trim().split(/\s+/).filter((t) => t.length > 0);
	const action = toks.shift();
	const flags: Record<string, string> = {};
	const rest: string[] = [];
	for (let i = 0; i < toks.length; i++) {
		const tok = toks[i]!;
		if (tok.startsWith("--")) {
			const value = toks[++i];
			if (value === undefined) throw new Error(`${tok} needs a value\n${wireUsage()}`);
			flags[tok.slice(2)] = value;
		} else rest.push(tok);
	}
	const allow = (names: string[]) => {
		for (const k of Object.keys(flags)) if (!names.includes(k)) throw new Error(`unknown flag --${k} for wire ${action}\n${wireUsage()}`);
	};
	switch (action) {
		case "stats":
			allow(["source"]);
			if (rest.length > 0) throw new Error(`wire stats takes no id\n${wireUsage()}`);
			return { action, source: flags["source"] };
		case "get":
			allow(["out"]);
			if (rest.length !== 1) throw new Error(`wire get takes one record id\n${wireUsage()}`);
			return { action, id: rest[0]!, out: flags["out"] };
		case "verify":
			allow(["source", "since"]);
			if (rest.length > 0) throw new Error(`wire verify takes no id\n${wireUsage()}`);
			return { action, source: flags["source"], since: flags["since"] };
		default:
			throw new Error(wireUsage());
	}
}

// ─────────────────────────── reads ───────────────────────────

function mb(n: number): string {
	return `${(n / 1e6).toFixed(1)} MB`;
}

/** Render the store's totals. Pure over its argument. */
export function renderWireStats(s: WireStats, source?: string): string {
	const stored = s.blockBytes + s.layoutBytes;
	const scope = source ? ` from source ${source}` : "";
	if (s.records === 0) return `The wire store holds no bodies${scope}.`;
	const ratio = stored > 0 ? (s.rawBytes / stored).toFixed(1) : "∞";
	return [
		`The wire store holds ${s.records} bodies${scope}, ${mb(s.rawBytes)} as recorded.`,
		`It spends ${mb(stored)} on them: ${mb(s.blockBytes)} in ${s.blocks} blocks and ${mb(s.layoutBytes)} in layouts, ${ratio} times less than the bodies.`,
		source ? "Blocks are shared across sources, so the block figures count the whole store." : "",
	]
		.filter((l) => l.length > 0)
		.join("\n");
}

/** Rebuild every selected body and check it against the SHA-256 stored with it. */
export async function verifyWire(db: AsyncDatabase, q: { source?: string; since?: string }): Promise<{ checked: number; failed: Array<{ id: string; error: string }> }> {
	const ids = await wireRecordIds(db, q);
	const failed: Array<{ id: string; error: string }> = [];
	for (const id of ids) {
		try {
			if (!(await readWireRecord(db, id))) failed.push({ id, error: "not found" });
		} catch (err) {
			failed.push({ id, error: err instanceof Error ? err.message : String(err) });
		}
	}
	return { checked: ids.length, failed };
}

// ─────────────────────────── command surface ───────────────────────────

/** `/prospect-wire`: totals, one body, or a check of every body in the wire store. */
export async function prospectWire(rawArgs: string, ctx: ExtensionCommandContext): Promise<void> {
	try {
		const q = parseWireArgs(rawArgs ?? "");
		if (q.action === "stats") {
			const s = await withReadOnlyIndex((db) => wireStats(db, { source: q.source }));
			console.log(renderWireStats(s, q.source));
			return;
		}
		if (q.action === "get") {
			const bytes = await withReadOnlyIndex((db) => readWireRecord(db, q.id));
			if (!bytes) throw new Error(`the wire store holds no record ${q.id}`);
			if (q.out) fs.writeFileSync(q.out, bytes, { mode: 0o600 });
			else process.stdout.write(bytes);
			return;
		}
		const { checked, failed } = await withReadOnlyIndex((db) => verifyWire(db, q));
		if (failed.length === 0) {
			console.log(`All ${checked} bodies rebuild to the bytes they recorded.`);
			return;
		}
		const shown = failed.slice(0, 20).map((f) => `  ${f.id}: ${f.error}`);
		ctx.ui.notify(`prospect wire verify: ${failed.length} of ${checked} bodies do not rebuild:\n${shown.join("\n")}`, "error");
	} catch (err) {
		ctx.ui.notify(`prospect wire: ${err instanceof Error ? err.message : String(err)}`, "error");
	}
}
