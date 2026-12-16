import * as fs from "node:fs";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { ExtensionCommandContext } from "../pi-stubs.js";
import { getDbPath } from "../config.js";
import { openAsyncDatabase } from "../db/async-db.js";
import { migrate } from "../db/schema.js";
import { BenchStore, type ModelRef } from "../bench/store.js";
import { providerFromSpec, type ModelProvider } from "../bench/provider.js";
import { isLiveRoute } from "../bench/live-provider.js";
import { runFirstMatrix, FIRST_MATRIX_VARIANTS, type MatrixResult, type MatrixSettings } from "../bench/matrix.js";
import type { VariantRunner, VariantSpec } from "../bench/variant-runner.js";
import { ValeCli, type ValeChecker } from "../bench/vale.js";
import { CommandVariantRunner } from "../bench/command-runner.js";
import { ModelSettings } from "../bench/types.js";

/**
 * `/prospect-bench matrix --settings FILE [--provider recorded:FIXTURE] [--out FILE]`:
 * run the rewriting evaluation bench's first matrix. Every model call goes
 * through the recipe-keyed experiment store and the wire block store, so a
 * second run of the same settings reuses every stored answer and spends nothing.
 *
 * Reads only local data: the corpus file named in the settings, the Vale rules
 * at the configured path, and the variant programs in their local folder.
 * No private byte belongs in this repository.
 */

export const BenchModelRef = Type.Object(
	{
		id: Type.String(),
		settings: ModelSettings,
	},
	{ additionalProperties: false },
);

export const BenchPrice = Type.Object(
	{
		modelId: Type.String(),
		input: Type.Number({ minimum: 0 }),
		cachedInput: Type.Number({ minimum: 0 }),
		cacheWrite: Type.Number({ minimum: 0 }),
		output: Type.Number({ minimum: 0 }),
		effectiveFrom: Type.Optional(Type.String()),
		source: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

export const BenchSettingsFile = Type.Object(
	{
		runId: Type.String(),
		label: Type.String(),
		sampleId: Type.String(),
		seed: Type.String(),
		corpusPath: Type.String(),
		provider: Type.String(),
		valeConfig: Type.String(),
		models: Type.Array(BenchModelRef),
		panel: Type.Array(Type.Object({ name: Type.String(), modelId: Type.String() }, { additionalProperties: false })),
		preferenceJudge: Type.Object({ modelId: Type.String() }, { additionalProperties: false }),
		panelVersion: Type.String(),
		variantRunner: Type.Object(
			{
				bin: Type.String(),
				bindFlag: Type.String(),
				moduleOp: Type.String(),
				variantDir: Type.String(),
				preludeFiles: Type.Optional(Type.Array(Type.String())),
			},
			{ additionalProperties: false },
		),
		variants: Type.Optional(Type.Array(Type.String())),
		minVotes: Type.Optional(Type.Integer()),
		bootstrap: Type.Optional(Type.Integer()),
		perHalf: Type.Optional(Type.Integer()),
		/** Ceiling in US dollars for the whole run; a live provider needs one. */
		budgetUsd: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
		/** USD per million tokens per model id, the prices the ceiling sums with. */
		prices: Type.Optional(Type.Array(BenchPrice)),
	},
	{ additionalProperties: false },
);
export type BenchSettingsFile = Static<typeof BenchSettingsFile>;

export interface BenchArgs {
	action: "matrix";
	settings: string;
	provider?: string;
	out?: string;
}

export function benchUsage(): string {
	return ["Usage: prospect bench matrix --settings <file.json> [--provider recorded:<fixture.json>] [--out <file>]"].join("\n");
}

export function parseBenchArgs(args: string): BenchArgs {
	const toks = (args ?? "").trim().split(/\s+/).filter((t) => t.length > 0);
	const action = toks.shift();
	if (action !== "matrix") throw new Error(benchUsage());
	let settings: string | undefined;
	let provider: string | undefined;
	let out: string | undefined;
	while (toks.length > 0) {
		const flag = toks.shift()!;
		const value = toks.shift();
		if (value === undefined) throw new Error(`${flag} needs a value\n${benchUsage()}`);
		if (flag === "--settings") settings = value;
		else if (flag === "--provider") provider = value;
		else if (flag === "--out") out = value;
		else throw new Error(`unknown flag ${flag} for bench ${action}\n${benchUsage()}`);
	}
	if (!settings) throw new Error(`bench matrix needs --settings\n${benchUsage()}`);
	return { action, settings, provider, out };
}

/** Expand a leading `~` to the home directory, as a shell does; other paths pass through unchanged. */
export function expandHome(p: string): string {
	return p.replace(/^~(?=$|\/)/, process.env["HOME"] ?? "~");
}

export interface BenchDeps {
	provider?: ModelProvider;
	runner?: VariantRunner;
	vale?: ValeChecker;
	/** Environment the live provider reads its key variable from; process.env when absent. */
	env?: Record<string, string | undefined>;
}

/** Run the command body with explicit seams; the CLI and tests both call this. */
export async function benchMain(args: string, deps: BenchDeps = {}, cwd = process.cwd()): Promise<MatrixResult> {
	const a = parseBenchArgs(args);
	const settingsPath = path.resolve(cwd, a.settings);
	const raw: unknown = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
	if (!Check(BenchSettingsFile, raw)) throw new Error(`bench settings ${settingsPath} does not match the expected schema`);
	const settingsFile = raw as BenchSettingsFile;
	const spec = a.provider ?? settingsFile.provider;
	const provider = deps.provider ?? providerFromSpec(spec, deps.env ?? process.env);
	if (deps.provider === undefined && isLiveRoute(spec)) {
		if (settingsFile.budgetUsd === undefined) throw new Error("bench settings needs budgetUsd for a live provider: a paid run stops at its ceiling");
		for (const m of settingsFile.models) await provider.verify?.(m.settings);
	}
	if (settingsFile.budgetUsd !== undefined) {
		const priced = new Set((settingsFile.prices ?? []).map((p) => p.modelId));
		for (const m of settingsFile.models) {
			if (!priced.has(m.id)) throw new Error(`bench settings budgetUsd needs a price row for model '${m.id}'`);
		}
	}
	const runner =
		deps.runner ??
		new CommandVariantRunner({
			bin: expandHome(settingsFile.variantRunner.bin),
			bindFlag: settingsFile.variantRunner.bindFlag,
			moduleOp: settingsFile.variantRunner.moduleOp,
			variantDir: expandHome(settingsFile.variantRunner.variantDir),
			preludeFiles: settingsFile.variantRunner.preludeFiles,
		});
	const vale = deps.vale ?? new ValeCli({ configPath: expandHome(settingsFile.valeConfig) });
	const db = openAsyncDatabase(getDbPath());
	try {
		await migrate(db);
		const store = new BenchStore(db, provider);
		if (settingsFile.prices !== undefined) {
			await store.registerPrices(settingsFile.prices.map((p) => ({ modelId: p.modelId, effectiveFrom: p.effectiveFrom ?? "", input: p.input, cachedInput: p.cachedInput, cacheWrite: p.cacheWrite, output: p.output, source: p.source })));
		}
		if (settingsFile.budgetUsd !== undefined) store.setBudget(settingsFile.budgetUsd);
		const wanted = settingsFile.variants;
		const variants: VariantSpec[] = wanted ? FIRST_MATRIX_VARIANTS.filter((v) => wanted.includes(v.name)) : FIRST_MATRIX_VARIANTS;
		const settings: MatrixSettings = {
			runId: settingsFile.runId,
			label: settingsFile.label,
			sampleId: settingsFile.sampleId,
			seed: settingsFile.seed,
			corpusPath: expandHome(settingsFile.corpusPath),
			variants,
			models: settingsFile.models as ModelRef[],
			panel: settingsFile.panel,
			preferenceJudge: settingsFile.preferenceJudge,
			panelVersion: settingsFile.panelVersion,
			minVotes: settingsFile.minVotes,
			bootstrap: settingsFile.bootstrap,
			perHalf: settingsFile.perHalf,
			benchCommit: process.env["PROSPECT_BENCH_COMMIT"] ?? "0.3.0",
		};
		const result = await runFirstMatrix(store, { ...settings, vale, runner });
		const text = renderMatrixSummary(result);
		if (a.out === undefined) {
			console.log(text);
		} else {
			const outPath = path.resolve(cwd, a.out);
			fs.writeFileSync(outPath, JSON.stringify(result, null, 1));
			console.log(renderSummaryTable(result));
			console.log(`\nfull result written to ${outPath}`);
		}
		return result;
	} finally {
		await db.close();
	}
}

function renderSummaryTable(result: MatrixResult): string {
	const header = `${"variant".padEnd(18)} ${"elo".padStart(5)} ${"90% interval".padStart(11)} ${"vale".padStart(6)} ${"pref".padStart(6)} ${"cache".padStart(6)} ${"in tok".padStart(8)}`;
	const rows = result.summary.map(
		(s) =>
			`${s.variant.padEnd(18)} ${String(s.elo ?? "-").padStart(5)} ${`${s.eloLow ?? "-"}..${s.eloHigh ?? "-"}`.padStart(11)} ${`${Math.round(100 * s.valePassRate)}%`.padStart(6)} ${`${Math.round(100 * s.prefPassRate)}%`.padStart(6)} ${`${Math.round(100 * s.cacheHitRate)}%`.padStart(6)} ${String(s.inputTokens).padStart(8)}`,
	);
	return [header, ...rows].join("\n");
}

export function renderMatrixSummary(result: MatrixResult): string {
	return [
		`bench run ${result.runId}: ${result.texts} texts, ${result.variants.length} variants, ${result.results.length} rewrites, ${result.judgeCalls} judge calls, ${result.dedupeHits} dedupe hits`,
		renderSummaryTable(result),
	].join("\n");
}

/** Slash-command and CLI handler: prints the summary and reports errors through the context. */
export async function prospectBench(args: string, ctx: ExtensionCommandContext): Promise<void> {
	try {
		await benchMain(args, {}, ctx.cwd ?? process.cwd());
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		ctx.ui.notify(`prospect bench: ${message}`, "error");
	}
}

// Keep the settings schema referenced for tools that import this module's shapes.
export type BenchSettingsModelSettings = ModelSettings;
