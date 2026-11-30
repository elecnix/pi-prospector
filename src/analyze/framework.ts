/**
 * AnalyzerFramework — registers analyzers and runs them incrementally over
 * session data, producing an append-only, versioned analysis graph.
 *
 * Incrementality model
 * ─────────────────────
 * Each analyzer's `plan()` enumerates the logical *units* of work for a session
 * (e.g. one unit per turn-pair, or one unit per session). Each unit carries a
 * `source_set_hash` identifying exactly which inputs it covers.
 *
 * `scan()` classifies every planned unit against the current graph state:
 *   - current  — a node already exists for this exact recipe (analyzer version +
 *                config fingerprint + source set). Nothing to do.
 *   - stale    — a node exists for this source set but under a different recipe.
 *                Staleness carries its *reasons*: `major`/`minor` (the analyzer
 *                version moved, graded by the author) and/or `config` (the user's
 *                setup changed, ungraded).
 *   - missing  — no node exists for this source set at all.
 *
 * Lineage follows the unit's *subject* (its anchor, plus the subject an analyzer
 * names when it plans several units on one anchor; see lineage.ts): every node a
 * run writes revises the current nodes of its subject, so a session that grew,
 * whose session-level unit is `missing` under its new source set, still ends with
 * one current node.
 *
 * Revise reasons (a run's reach)
 *   - no reasons (default): only `missing` units are analysed; existing nodes are
 *     left untouched.
 *   - any of `major`/`minor`/`config`: a stale unit is also analysed when one of
 *     its reasons was requested (`minor` implies `major`). A recomputed unit
 *     produces a new node linked to its predecessor by a `revises` edge, so both
 *     versions coexist "at the same level" and the lineage is navigable. The
 *     reasons only *select* units; a selected unit is always recomputed to the
 *     current recipe in full — latest version, config, and resolved model.
 *   - `reviseWhere` narrows that selection further: a stale unit is revised only
 *     when its prior node's content matches every filter (for example, only the
 *     lexicon terms whose current verdict is `category=profanity`). When the
 *     latest node predates the current version, an earlier node of the same
 *     lineage may match instead — the bump can move a conclusion the old version
 *     later re-filed under another value. It never touches `missing` work, which
 *     has no prior node to match.
 *
 * There is no crash-recovery bookkeeping. Idempotency is structural: a finished
 * node is `current` (skipped on the next run); an unfinished unit is still
 * `missing`/`stale` and is simply picked up again. Re-running after any failure
 * converges with no special handling.
 */

import { Type, type Static } from "typebox";
import { contentMatchesFilters, type FilterSpec } from "./content-filter.js";
import { type AsyncDatabase } from "../db/async-db.js";
import type {
	Analyzer,
	AnalyzerConfig,
	AnalyzerPlanContext,
	AnalyzerRunContext,
	AnalyzerRunResult,
	AnalysisNodeRow,
	AnalysisResult,
	AnalysisUnit,
	ClassifiedUnit,
	IdentityReader,
	LLMCaller,
	MessageRow,
	ModelTierConfig,
	ReviseReason,
	RunSummary,
} from "./types.js";
import {
	computeConfigFingerprint,
	computeInputKey,
	computeOutputKey,
	computePromptBundleHash,
	shortHash,
	uuidv7,
} from "./input-hash.js";
import {
	expandReviseReasons,
	gradeVersionMove,
	parseVersionId,
	reachLabel,
	versionIdOf,
} from "./version.js";
import { EDGE_KINDS, REF_KINDS, validateEdge } from "./edge-kinds.js";
import { getActiveAssertionsForKinds, computeAssertionFingerprint } from "../db/assertions.js";
import {
	createRun,
	finishRun,
	findLatestNodeBySourceSet,
	findNodeByInputKey,
	getLatestNodesByAnalyzerAcrossSessions,
	isLineageRepaired,
	recordLineageRepair,
	getAnchoredMessageIds,
	getLineageHeads,
	getMessage,
	getNode,
	getNodeVersions,
	getSessionNodes,
	getSupersededNodeIds,
	insertEdge,
	insertNode,
	registerPrompt,
	resolveConfig,
	upsertAnalyzerDef,
	upsertAnalyzerVersion,
} from "../db/analysis-queries.js";
import { prep } from "../db/prepared.js";
import { getSubagentRunsForSession, getBackgroundTasksForSession } from "../db/queries.js";
import { materializeProposalsFromNode, applyValidationFromNode, applyRestatementFromNode } from "./proposal-materializer.js";
import { mapWithConcurrency } from "./concurrency.js";
import { groupBySubject, isNewerVersion, repairEdges, scopedSubjectKey, sharedSubjectKeys, unitSubjectKey } from "./lineage.js";
import type { DecisionCaller } from "./decision-model.js";
import { buildTurnPairs, type TurnPair } from "./analyzers/turn-pair-core/build.js";
import { scanCwdSmoothness, type CwdSmoothnessCache } from "./analyzers/session-overview/cross-session.js";

export interface FrameworkDeps {
	db: AsyncDatabase;
	llm: LLMCaller;
	/** The decision-model seam (#338). Absent when the run has none. */
	decide?: DecisionCaller;
	modelTiers: ModelTierConfig;
	/**
	 * Per-analyzer config overrides keyed by analyzer id, merged over each
	 * analyzer's shipped defaults. Everything the user sets is `config`, so an
	 * override changes the config fingerprint and marks affected nodes stale for
	 * the (ungraded) `config` reason rather than silently reusing them.
	 */
	configOverrides?: Record<string, Record<string, unknown>>;
	/**
	 * How many of one analyzer's units may be in flight at once. Defaults to 1,
	 * preserving the previous sequential behaviour unless a caller opts in.
	 *
	 * This is not a second provider limit — the semaphore around the LLM caller
	 * remains the only cap on provider load. It exists so that a *single* session
	 * can reach that cap: without it, fan-out is bounded by how many sessions
	 * happen to be doing LLM work at the same moment, which left the gate ~30%
	 * utilised on a real corpus and pinned `--session X` runs to concurrency 1.
	 */
	unitConcurrency?: number;
}

interface ResolvedAnalyzer {
	analyzer: Analyzer;
	config: AnalyzerConfig;
	promptBundleHash: string;
	configFingerprint: string;
}

/**
 * Session-scoped inputs, memoised once per `run()`/`scan()` invocation and keyed
 * by session id so a sibling (cross-session contrast) or an id-taking accessor
 * (proposal-validate) can never be served another session's analysis. Messages
 * and turn pairs are immutable for a session's lifetime; the node set is
 * invalidated on write so a later analyzer in the same run sees fresh dependency
 * output (the same discipline as the corpus-wide `globalNodeCache`).
 */
interface SessionInputCache {
	messages: Map<string, MessageRow[]>;
	sessionNodes: Map<string, AnalysisNodeRow[]>;
	/** The session's dependency view: its live nodes minus those a live node revises. */
	currentNodes: Map<string, AnalysisNodeRow[]>;
	turnPairs: Map<string, TurnPair[]>;
}

function newSessionInputCache(): SessionInputCache {
	return { messages: new Map(), sessionNodes: new Map(), currentNodes: new Map(), turnPairs: new Map() };
}

export class AnalyzerFramework {
	private readonly analyzers = new Map<string, Analyzer>();
	/** The lineage repair of each analyzer this framework ran or repaired (see `repairLineage`). */
	private readonly repairs = new Map<string, Promise<number>>();

	/**
	 * Corpus-wide dependency reads, cached for this framework's lifetime.
	 *
	 * `turn-frustration.plan()` loads and parses the entire lexicon once per
	 * session. Measured at 13,436 terms that is 42ms — 34ms of SQL and 8ms of
	 * JSON.parse — repeated for all 1,533 sessions, and it grows linearly with the
	 * lexicon, so it gets worse for as long as the corpus keeps learning.
	 *
	 * Invalidated whenever that analyzer writes a node, so a term judged during a
	 * run is still visible to sessions analysed later in the same run.
	 */
	private readonly globalNodeCache = new Map<string, AnalysisNodeRow[]>();

	/**
	 * Per-`cwd` smoothness scans, cached for this framework's lifetime so that
	 * concurrent sessions in the same repo share one sibling assessment instead
	 * of each re-scanning the whole repo (#232). Keyed by `cwd`; the scan runs
	 * from a narrow SQL projection (no `content_thinking`) so a thousand-sibling
	 * repo costs a fraction of the full-message path.
	 */
	private readonly cwdSmoothnessCache = new Map<string, Promise<CwdSmoothnessCache>>();

	constructor(private readonly deps: FrameworkDeps) {}

	/** Register an analyzer and persist its def, version, prompts, and default config. */
	async register(analyzer: Analyzer): Promise<void> {
		await upsertAnalyzerDef(this.deps.db, analyzer.def);
		await upsertAnalyzerVersion(this.deps.db, analyzer.version);
		for (const prompt of Object.values(analyzer.prompts)) {
			await registerPrompt(this.deps.db, prompt);
		}
		this.analyzers.set(analyzer.def.id, analyzer);
	}

	get(id: string): Analyzer | undefined {
		return this.analyzers.get(id);
	}

	list(): Analyzer[] {
		return [...this.analyzers.values()];
	}

	/**
	 * Classify the work for a session without performing any analysis. This is
	 * the efficient full-graph rescan: it runs each analyzer's `plan()` and
	 * compares every unit against existing nodes. Pure read; no side effects.
	 */
	async scan(sessionId: string, analyzerIds?: string[]): Promise<ClassifiedUnit[]> {
		const order = this.topologicalSort(analyzerIds);
		const cache = newSessionInputCache();
		const out: ClassifiedUnit[] = [];
		for (const analyzerId of order) {
			const resolved = await this.resolve(analyzerId);
			const planCtx = await this.buildPlanContext(resolved.analyzer, resolved.config, sessionId, cache);
			const units = await resolved.analyzer.plan(planCtx);
			for (const unit of units) {
				out.push(await this.classify(resolved, unit));
			}
		}
		return out;
	}

	/**
	 * Run analysis for a session. With no revise reasons only missing units are
	 * produced; reasons (`major`/`minor`/`config`) additionally recompute matching
	 * stale units into new versions linked by `revises` edges. `reviseWhere`
	 * keeps only the stale units whose prior node's content matches every filter.
	 */
	async run(
		sessionId: string,
		opts: { revise?: ReviseReason[]; reviseWhere?: FilterSpec[]; analyzerIds?: string[]; modelSpec?: string } = {},
	): Promise<RunSummary> {
		const revise = opts.revise ?? [];
		const requested = expandReviseReasons(revise);
		const reviseWhere = opts.reviseWhere ?? [];
		const order = this.topologicalSort(opts.analyzerIds);

		const summary: RunSummary = {
			sessionId,
			revise,
			analyzerResults: [],
			nodesProduced: 0,
			nodesSkipped: 0,
			nodesRevised: 0,
			proposalsCreated: 0,
			costUsd: 0,
			tokensUsed: 0,
			errors: [],
		};

		// Session-scoped inputs are computed once per invocation and shared by every
		// analyzer in this run. Scoped here (not on the instance) so concurrent runs
		// over other sessions — the CLI drives one framework across a whole corpus —
		// can never cross-contaminate each other's cached input.
		// Repair every registered analyzer before any analyzer reads the session,
		// dependencies outside this run's selection included: a repair appends
		// revises edges, and a session's current nodes are cached on first read,
		// so a repair after that read would leave a superseded generation in the
		// cache for the consumers that follow. Each repair runs once per framework.
		await this.repairLineage();
		const cache = newSessionInputCache();
		for (const analyzerId of order) {
			const result = await this.runAnalyzer(analyzerId, sessionId, requested, reviseWhere, opts.modelSpec, summary, cache);
			summary.analyzerResults.push(result);
		}

		return summary;
	}

	private async runAnalyzer(
		analyzerId: string,
		sessionId: string,
		requested: ReadonlySet<ReviseReason>,
		reviseWhere: readonly FilterSpec[],
		modelSpec: string | undefined,
		summary: RunSummary,
		cache: SessionInputCache,
	): Promise<AnalyzerRunResult> {
		const resolved = await this.resolve(analyzerId);
		const { analyzer, config, promptBundleHash } = resolved;

		const planCtx = await this.buildPlanContext(analyzer, config, sessionId, cache);
		const units = await analyzer.plan(planCtx);

		const classified = await Promise.all(units.map((unit) => this.classify(resolved, unit)));
		// Within-run dedup by input_key. `scan()` snapshots every unit *before* any
		// insert, so if an analyzer plans two units that resolve to the same
		// source_set_hash (e.g. two byte-identical turn-pairs, or identical map/reduce
		// source sets), both classify as `missing` at snapshot time. They share one
		// input_key — by the framework's own contract they are the *same* logical
		// unit covering the same inputs — so a single node is correct. Without this
		// guard the first insert wins and the duplicate throws
		// `UNIQUE constraint failed: analysis_nodes.input_key`, leaving a spurious
		// error node and burning a redundant LLM call. (The cross-run case already
		// converges: on a later scan the duplicate finds the existing node via
		// findNodeByInputKey and classifies as `current`.)
		const seenInputKeys = new Set<string>();
		const todo: ClassifiedUnit[] = [];
		for (const c of classified) {
			const selected =
				c.status === "missing" ||
				(c.status === "stale" &&
					c.reasons.some((r) => requested.has(r)) &&
					(await priorMatches(this.deps.db, analyzer.def.id, c, reviseWhere)));
			if (!selected || seenInputKeys.has(c.inputKey)) continue;
			seenInputKeys.add(c.inputKey);
			todo.push(c);
		}
		const toCompute = await this.attachSupersedes(resolved, sessionId, units, todo);

		const runId = uuidv7();
		createRun(this.deps.db, {
			id: runId,
			analyzerId: analyzer.def.id,
			analyzerVersionId: versionIdOf(analyzer.version),
			configId: config.id,
			sessionId,
			mode: reachLabel(requested, reviseWhere),
			promptBundleHash,
			modelSpec,
		});

		const result: AnalyzerRunResult = {
			analyzerId: analyzer.def.id,
			runId,
			nodesProduced: 0,
			nodesSkipped: classified.length - toCompute.length,
			nodesRevised: 0,
			costUsd: 0,
			tokensUsed: 0,
			status: "ok",
		};

		const runCtx = this.buildRunContext(analyzer, config, sessionId, cache);

		// Units of one analyzer run concurrently, bounded by `unitConcurrency`.
		//
		// Sessions used to be the only axis of fan-out, so a session could never have
		// more than one call in flight however the limits were set. Measured over a
		// real corpus at 40-way session concurrency that left the LLM gate about 30%
		// utilised — many lanes were doing deterministic work and issuing no calls at
		// all — and `--session X` alone ran at concurrency 1 regardless of flags.
		//
		// This is safe to add underneath the existing limits rather than instead of
		// them: the global semaphore around the LLM caller is still the only thing
		// that decides how much load a provider sees, and better-sqlite3 is
		// synchronous, so persistence cannot interleave mid-write.
		//
		// Defaults to 1 so behaviour is unchanged unless a caller opts in.
		let stopDispatching = false;
		let abandoned = 0;
		const unitFailures: UnitFailure[] = [];
		await mapWithConcurrency(toCompute, this.deps.unitConcurrency ?? 1, async (item) => {
			// A configuration fault has already been seen: every remaining unit would
			// fail the same way, so skip without calling the analyzer. Units already
			// in flight still finish, which bounds the damage at the concurrency width
			// rather than at zero.
			if (stopDispatching) {
				abandoned++;
				return;
			}
			let analyzeStart = 0;
			try {
				analyzeStart = Date.now();
				const analyzed = await analyzer.analyze(item.unit, runCtx);
				// Wall-clock time to compute this node, measured at the framework boundary
				// (prompt build + LLM call + parse), not trusting a caller-supplied value.
				// This also covers deterministic nodes that never reach the LLM, so every
				// computed node carries an honest duration_ms regardless of analyzer kind.
				const analysis = {
					...analyzed,
					durationMs: Date.now() - analyzeStart,
				};
				// Cost is booked whether or not the node lands: the call was made.
				result.costUsd += analysis.costUsd ?? 0;
				result.tokensUsed += analysis.tokensUsed ?? 0;
				const created = await this.persistNode(resolved, runId, sessionId, item, analysis, cache);
				if (created === null) {
					// A peer run produced this exact recipe first. Identity *is* the recipe,
					// so the work is done — that is idempotency, not a failure. Reachable
					// both across concurrent sessions and, now, within one analyzer.
					result.nodesSkipped++;
					return;
				}
				result.nodesProduced++;
				if (created.revised) result.nodesRevised++;
				summary.proposalsCreated += created.proposalsCreated;
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const errorClass = errorClassOf(err);
				result.status = "partial";
				summary.errors.push(`${analyzer.def.id}: ${message}`);
				unitFailures.push({ anchorRef: item.unit.anchorRef, errorClass, message });
				await this.persistErrorNode(resolved, runId, sessionId, item, errorClass, message, Date.now() - analyzeStart, cache);
				// A misconfiguration is not a per-unit failure. Every remaining unit will
				// fail identically for one root cause that was knowable before the first
				// one ran, so continuing turns a single typo into an error node per unit —
				// a mis-specified model spec once produced 113,992 of them in five
				// seconds. Stop dispatching and report once. The units stay missing, so
				// they are simply picked up again once the configuration is fixed.
				if (isConfigurationFault(err)) stopDispatching = true;
			}
		});
		if (abandoned > 0) {
			summary.errors.push(
				`${analyzer.def.id}: stopped early — this looks like a configuration problem that ` +
				`would hit the remaining ${abandoned} unit(s) identically. Fix it and re-run; ` +
				`they are still missing, so nothing is lost.`,
			);
		}

		finishRun(this.deps.db, runId, {
			status: result.status,
			nodesProduced: result.nodesProduced,
			nodesSkipped: result.nodesSkipped,
			costUsd: result.costUsd,
			tokensUsed: result.tokensUsed,
			errorMessage: result.status === "partial" ? describeUnitFailures(unitFailures, toCompute.length) : null,
		});

		summary.nodesProduced += result.nodesProduced;
		summary.nodesSkipped += result.nodesSkipped;
		summary.nodesRevised += result.nodesRevised;
		summary.costUsd += result.costUsd;
		summary.tokensUsed += result.tokensUsed;

		return result;
	}

	// ───────────────────────── classification ─────────────────────────

	private async classify(resolved: ResolvedAnalyzer, unit: AnalysisUnit): Promise<ClassifiedUnit> {
		const { analyzer, configFingerprint } = resolved;
		const inputKey = computeInputKey({
			analyzerId: analyzer.def.id,
			analyzerVersionId: versionIdOf(analyzer.version),
			configFingerprint,
			sourceSetHash: unit.sourceSetHash,
		});

		// Error nodes carry a decoupled identity, so `findNodeByInputKey` matches
		// only a successful result at this exact recipe, and `findLatestNodeBySourceSet`
		// skips errors. A unit whose only history is failures therefore classifies as
		// `missing` and is recomputed on the next scan that reaches it.
		if (await findNodeByInputKey(this.deps.db, inputKey)) {
			return { analyzerId: analyzer.def.id, unit, status: "current", inputKey, reasons: [] };
		}

		const prior = await findLatestNodeBySourceSet(this.deps.db, analyzer.def.id, unit.sourceSetHash);
		if (prior) {
			const reasons = this.gradeStale(resolved, prior);
			return {
				analyzerId: analyzer.def.id,
				unit,
				status: "stale",
				inputKey,
				priorNodeId: prior.id,
				priorOutputKey: prior.output_key,
				priorContentJson: prior.content_json,
				reasons,
			};
		}

		return { analyzerId: analyzer.def.id, unit, status: "missing", inputKey, reasons: [] };
	}

	/**
	 * Why is an existing node out of date? At most one version reason
	 * (`major`/`minor`, graded by the author from the version move) plus `config`
	 * when the user's config fingerprint differs. A pure version downgrade yields
	 * no reason, so the newer node is left in place.
	 */
	private gradeStale(resolved: ResolvedAnalyzer, prior: AnalysisNodeRow): ReviseReason[] {
		const reasons: ReviseReason[] = [];
		const versionReason = gradeVersionMove(parseVersionId(prior.analyzer_version_id), {
			major: resolved.analyzer.version.major,
			minor: resolved.analyzer.version.minor,
		});
		if (versionReason) reasons.push(versionReason);
		if (prior.config_fingerprint !== resolved.configFingerprint) reasons.push("config");
		return reasons;
	}

	/**
	 * Give each unit about to be computed the current nodes of its subject, which
	 * its new node will revise.
	 *
	 * A unit whose source set changed — a session-level unit after the session
	 * grew, a consumer after an upstream conclusion moved — classifies `missing`,
	 * because no node exists for its source set. Its subject still has a node:
	 * the one drawn from the shorter session. Without this the new node would sit
	 * beside it, and both would be current.
	 *
	 * Units that share a subject key in one plan keep the lineage of their source
	 * set only, as does a subject whose current nodes include two from one run:
	 * either way, nothing says which old node a new one replaces.
	 *
	 * Returns the units to compute. A unit whose subject holds a node of a newer
	 * analyzer version is left out: a downgrade never replaces a newer conclusion,
	 * as `gradeStale` grades it, and computing it would leave two current nodes.
	 */
	private async attachSupersedes(
		resolved: ResolvedAnalyzer,
		sessionId: string,
		planned: readonly AnalysisUnit[],
		todo: ClassifiedUnit[],
	): Promise<ClassifiedUnit[]> {
		if (todo.length === 0) return todo;
		const { analyzer } = resolved;
		const heads = await getLineageHeads(this.deps.db, analyzer.def.id, sessionId, analyzer.subjectOfNode !== undefined);
		if (heads.length === 0) return todo;
		const groups = groupBySubject(heads, analyzer.subjectOfNode);
		const shared = sharedSubjectKeys(planned);
		const version = versionIdOf(analyzer.version);
		const kept: ClassifiedUnit[] = [];
		for (const item of todo) {
			const group = shared.has(unitSubjectKey(item.unit)) ? undefined : groups.get(scopedSubjectKey(sessionId, item.unit));
			if (group?.some((h) => isNewerVersion(h, version))) continue;
			if (group) item.supersedes = group.map((h) => h.output_key);
			kept.push(item);
		}
		return kept;
	}

	/**
	 * Link the generations written before lineage followed the subject.
	 *
	 * For every registered analyzer whose repair is not yet recorded, the current
	 * nodes are grouped by subject, as a run groups them, and in each group of two
	 * or more the node the framework would have left current revises the others.
	 * Only edges are appended; no node changes. A run also repairs an analyzer
	 * before it writes that analyzer's nodes, so every writer, not only
	 * `prospect analyze`, leaves a record for each analyzer it wrote.
	 *
	 * An analyzer that is not registered here is left for a run that registers it:
	 * without its declared subjects, its nodes could be grouped wrongly.
	 */
	async repairLineage(): Promise<{ analyzerId: string; edges: number }[]> {
		const out: { analyzerId: string; edges: number }[] = [];
		for (const analyzerId of this.analyzers.keys()) {
			const edges = await this.ensureRepaired(analyzerId);
			if (edges > 0) out.push({ analyzerId, edges });
		}
		return out;
	}

	/**
	 * Repair one analyzer's lineage once per framework. Resolves to the edges this
	 * call appended: the first call reports them, a later one waits for the same
	 * repair and reports none.
	 */
	private ensureRepaired(analyzerId: string): Promise<number> {
		const pending = this.repairs.get(analyzerId);
		if (pending) return pending.then(() => 0);
		const repair = this.repairAnalyzer(analyzerId);
		this.repairs.set(analyzerId, repair);
		return repair;
	}

	private async repairAnalyzer(analyzerId: string): Promise<number> {
		const subjectOfNode = this.analyzers.get(analyzerId)?.subjectOfNode;
		// The record is checked, the heads read and the edges written in one
		// transaction, so a run writing this analyzer's nodes, or another process
		// repairing it, cannot land between them.
		const edges = await this.deps.db.transaction(async () => {
			if (await isLineageRepaired(this.deps.db, analyzerId)) return 0;
			const heads = await getLineageHeads(this.deps.db, analyzerId, null, subjectOfNode !== undefined);
			const found = repairEdges(heads, subjectOfNode);
			for (const edge of found) {
				await insertEdge(this.deps.db, {
					fromNodeId: edge.fromNodeId,
					toRefKind: REF_KINDS.ANALYSIS_NODE,
					toRefId: edge.toOutputKey,
					edgeKind: EDGE_KINDS.REVISES,
					ordinal: 0,
				});
			}
			await recordLineageRepair(this.deps.db, analyzerId, found.length);
			return found.length;
		})();
		if (edges > 0) this.globalNodeCache.delete(analyzerId);
		return edges;
	}

	// ───────────────────────── persistence ─────────────────────────

	/**
	 * Write a finished analysis into the graph. Returns `null` when a concurrent
	 * run already wrote a node for this exact recipe — see the caller for why that
	 * is a skip rather than an error.
	 */
	private async persistNode(
		resolved: ResolvedAnalyzer,
		runId: string,
		sessionId: string,
		item: ClassifiedUnit,
		analysis: AnalysisResult,
		cache: SessionInputCache,
	): Promise<{ nodeId: string; proposalsCreated: number; revised: boolean } | null> {
		const { analyzer, config } = resolved;
		const nodeId = uuidv7();
		const now = new Date().toISOString();
		const contentJson = JSON.stringify(analysis.contentJson);
		// Content-addressed result identity: a downstream consumer references this
		// key in its source set, so a changed output propagates into the consumer's
		// input_key. Reproducible from (input_key, content) on any machine.
		const outputKey = computeOutputKey(item.inputKey, analysis.contentJson);
		// Version lineage: the new node revises its stale predecessor (same source
		// set, older recipe) and every current node of its subject. Edges reference
		// the predecessors' content-addressed output_key (not their uuid), so
		// lineage edges reproduce across a wipe/rebuild like every other identity.
		// A target the analyzer's own edges already revise is not linked twice.
		const ownRevises = new Set(analysis.edges.filter((e) => e.edgeKind === EDGE_KINDS.REVISES).map((e) => e.toRefId));
		const revisesTargets = [
			...new Set([...(item.status === "stale" && item.priorOutputKey ? [item.priorOutputKey] : []), ...(item.supersedes ?? [])]),
		].filter((key) => !ownRevises.has(key));

		// The node and every edge it declares go in as one transaction.
		//
		// Two reasons. Measured, statements sharing a transaction cost 0.029ms per
		// node against 0.16ms when each pays its own fsync — a 5.7x cut on the write
		// path. And correctness: an edge that fails validation used to leave the node
		// already inserted with no edges, producing a node that exists but can never
		// be traced back to anything. That silently violates "a proposal can always be
		// traced, via edges, back to the conversation evidence that justifies it".
		const writeNodeAndEdges = this.deps.db.transaction(async () => {
			await insertNode(this.deps.db, {
				id: nodeId,
				sessionId,
				analyzerId: analyzer.def.id,
				analyzerVersionId: versionIdOf(analyzer.version),
				configId: config.id,
				runId,
				nodeKind: analysis.nodeKind,
				contentJson,
				sourceSetHash: item.unit.sourceSetHash,
				inputKey: item.inputKey,
				outputKey,
				configFingerprint: resolved.configFingerprint,
				modelUsed: analysis.modelUsed ?? null,
				costUsd: analysis.costUsd ?? null,
				tokensUsed: analysis.tokensUsed ?? null,
				inputTokens: analysis.inputTokens ?? null,
				cachedInputTokens: analysis.cachedInputTokens ?? null,
				outputTokens: analysis.outputTokens ?? null,
				durationMs: analysis.durationMs ?? null,
				createdAt: now,
			});
			await this.persistEdges(nodeId, config, analysis);
			for (const target of revisesTargets) {
				await insertEdge(this.deps.db, {
					fromNodeId: nodeId,
					toRefKind: REF_KINDS.ANALYSIS_NODE,
					toRefId: target,
					edgeKind: EDGE_KINDS.REVISES,
					ordinal: 0,
				});
			}
		});

		try {
			await writeNodeAndEdges();
		} catch (err) {
			if (isDuplicateInputKey(err)) return null;
			throw err;
		}

		// This analyzer's corpus-wide view just changed, so any cached copy is stale.
		this.globalNodeCache.delete(analyzer.def.id);
		// …and this session's node set is stale too: a later analyzer in the same run
		// must see this freshly written node as a dependency.
		cache.sessionNodes.delete(sessionId);
		cache.currentNodes.delete(sessionId);

		let proposalsCreated = 0;
		if (analysis.nodeKind === "summary" || analysis.nodeKind === "proposal") {
			proposalsCreated = await materializeProposalsFromNode(this.deps.db, {
				sessionId,
				analyzerId: analyzer.def.id,
				sourceNodeId: nodeId,
				sourceOutputKey: outputKey,
				contentJson: analysis.contentJson,
				now,
			});
		} else if (analysis.nodeKind === "validation") {
			// Symmetric to materialisation: a validation node writes its grounded
			// replay score back onto the proposal it scored (matched by input_key).
			await applyValidationFromNode(this.deps.db, {
				validationNodeId: nodeId,
				contentJson: analysis.contentJson,
				now,
			});
		} else if (analysis.nodeKind === "restatement") {
			// Likewise: a restatement node writes whether the proposal's rule is a
			// gap or already in the instruction corpus back onto the proposal.
			await applyRestatementFromNode(this.deps.db, {
				restatementNodeId: nodeId,
				contentJson: analysis.contentJson,
				now,
			});
		}

		return { nodeId, proposalsCreated, revised: revisesTargets.length > 0 };
	}

	private async persistEdges(nodeId: string, config: AnalyzerConfig, analysis: AnalysisResult): Promise<void> {
		let ordinal = 0;
		for (const edge of analysis.edges) {
			validateEdge(edge.edgeKind, edge.toRefKind);
			await insertEdge(this.deps.db, {
				fromNodeId: nodeId,
				toRefKind: edge.toRefKind,
				toRefId: edge.toRefId,
				edgeKind: edge.edgeKind,
				ordinal: edge.ordinal ?? ordinal,
			});
			ordinal++;
		}

		// Always record the config provenance edge.
		await insertEdge(this.deps.db, {
			fromNodeId: nodeId,
			toRefKind: REF_KINDS.CONFIG_VERSION,
			toRefId: config.id,
			edgeKind: EDGE_KINDS.USES_CONFIG,
			ordinal: ordinal++,
		});
	}

	private async persistErrorNode(
		resolved: ResolvedAnalyzer,
		runId: string,
		sessionId: string,
		item: ClassifiedUnit,
		errorClass: string,
		message: string,
		durationMs: number | undefined,
		cache: SessionInputCache,
	): Promise<void> {
		const { analyzer, config } = resolved;
		const nodeId = uuidv7();
		const now = new Date().toISOString();
		// An error node's identity is the recipe plus the failure's message and
		// timestamp (with the node id as a uniqueness nonce), so it never occupies
		// the recipe identity reserved for a successful result. The unit therefore
		// stays `missing` and is recomputed on the next scan that reaches it — error
		// nodes are an append-only record of failures, not a completion marker.
		const errorInputKey = shortHash(`error(${item.inputKey}|${message}|${now}|${nodeId})`);
		const content = { error: message, error_class: errorClass, anchor: item.unit.anchorRef, timestamp: now };
		try {
			await insertNode(this.deps.db, {
				id: nodeId,
				sessionId,
				analyzerId: analyzer.def.id,
				analyzerVersionId: versionIdOf(analyzer.version),
				configId: config.id,
				runId,
				nodeKind: "error",
				contentJson: JSON.stringify(content),
				sourceSetHash: item.unit.sourceSetHash,
				inputKey: errorInputKey,
				outputKey: computeOutputKey(errorInputKey, content),
				configFingerprint: resolved.configFingerprint,
				durationMs: durationMs ?? null,
				createdAt: now,
			});
			// An error node is still a node: a downstream dependency read must see it,
			// so drop this session's cached node set on write.
			cache.sessionNodes.delete(sessionId);
			cache.currentNodes.delete(sessionId);
		} catch {
			// Defensive: never let error-node persistence abort the run.
		}
	}

	// ───────────────────────── contexts ─────────────────────────

	private async buildPlanContext(
		analyzer: Analyzer,
		config: AnalyzerConfig,
		sessionId: string,
		cache: SessionInputCache,
	): Promise<AnalyzerPlanContext> {
		const messages = await this.loadMessagesCached(cache, sessionId);
		const allNodes = await this.loadSessionNodesCached(cache, sessionId);
		const ownNodes = allNodes.filter((n) => n.analyzer_id === analyzer.def.id);
		const current = await this.loadCurrentNodesCached(cache, sessionId);
		const dependencyNodes: Record<string, AnalysisNodeRow[]> = {};
		for (const depId of analyzer.def.dependencies) {
			dependencyNodes[depId] = current.filter((n) => n.analyzer_id === depId);
		}
		return {
			sessionId,
			messages,
			allNodes,
			ownNodes,
			dependencyNodes,
			getGlobalDependencyNodes: (depId) => this.globalDependencyNodes(analyzer, depId),
			getTurnPairs: (sid) => this.turnPairsCached(cache, sid),
			getCwdSmoothnessCache: (cwd, excludeId, minSiblingPairs) => this.cwdSmoothnessCached(cwd, excludeId, minSiblingPairs),
			config: config.configJson,
			db: this.deps.db,
		};
	}

	/**
	 * Corpus-scoped dependency read, shared by the plan and run contexts. Enforces
	 * the same declared-dependency rule as the session-scoped reads — only the
	 * session scope is lifted, never the dependency scope.
	 */
	private async globalDependencyNodes(analyzer: Analyzer, depId: string): Promise<AnalysisNodeRow[]> {
		if (!analyzer.def.dependencies.includes(depId)) {
			throw new Error(
				`Analyzer '${analyzer.def.id}' read dependency '${depId}' without declaring it. ` +
				`Add '${depId}' to def.dependencies.`,
			);
		}
		const cached = this.globalNodeCache.get(depId);
		if (cached) return cached;
		const rows = await getLatestNodesByAnalyzerAcrossSessions(this.deps.db, depId);
		this.globalNodeCache.set(depId, rows);
		return rows;
	}

	/**
	 * Per-`cwd` smoothness scan, cached for the framework's lifetime so concurrent
	 * sessions in the same repo share one sibling assessment (#232). The scan runs
	 * from a narrow SQL projection (no `content_thinking`), so assessing a
	 * thousand-sibling repo costs a fraction of the full-message path. The promise
	 * is cached (not the resolved value) so concurrent calls for the same `cwd`
	 * share a single in-flight scan rather than racing.
	 */
	private cwdSmoothnessCached(cwd: string, excludeId: string, minSiblingPairs: number): Promise<CwdSmoothnessCache> {
		const existing = this.cwdSmoothnessCache.get(cwd);
		if (existing) return existing;
		const scan = scanCwdSmoothness(this.deps.db, cwd, excludeId, minSiblingPairs);
		this.cwdSmoothnessCache.set(cwd, scan);
		return scan;
	}

	private buildRunContext(
		analyzer: Analyzer,
		config: AnalyzerConfig,
		sessionId: string,
		cache: SessionInputCache,
	): AnalyzerRunContext {
		const db = this.deps.db;
		const prompts: Record<string, string> = {};
		for (const [name, p] of Object.entries(analyzer.prompts)) prompts[name] = p.content;

		return {
			sessionId,
			db,
			getMessage: (id) => getMessage(db, id),
			getNode: (id) => getNode(db, id),
			// Derived from the cached per-session node set, so a dependency is read once
			// per session and stays fresh after this analyzer's writes invalidate it.
			// The declared-dependency guard throws synchronously (not via a rejected
			// promise) so a misuse is attributed to the caller that made it.
			getDependencyNodes: (depId) => {
				if (!analyzer.def.dependencies.includes(depId)) {
					throw new Error(
						`Analyzer '${analyzer.def.id}' read dependency '${depId}' without declaring it. ` +
						`Add '${depId}' to def.dependencies.`,
					);
				}
				return this.loadCurrentNodesCached(cache, sessionId).then((rows) =>
					rows.filter((n) => n.analyzer_id === depId),
				);
			},
			getGlobalDependencyNodes: (depId) => this.globalDependencyNodes(analyzer, depId),
			getSessionMessages: (sid) => this.loadMessagesCached(cache, sid),
			getSubagentRuns: (sid) => getSubagentRunsForSession(db, sid),
			getBackgroundTasks: (sid) => getBackgroundTasksForSession(db, sid),
			getTurnPairs: (sid) => this.turnPairsCached(cache, sid),
			llm: this.deps.llm,
			decide: this.deps.decide,
			config,
			prompts,
			modelTiers: this.deps.modelTiers,
		};
	}

	private async loadMessagesCached(cache: SessionInputCache, sessionId: string): Promise<MessageRow[]> {
		let rows = cache.messages.get(sessionId);
		if (!rows) {
			rows = await db_loadMessages(this.deps.db, sessionId);
			cache.messages.set(sessionId, rows);
		}
		return rows;
	}

	/**
	 * A dependency read sees the dependency's current generation: what it
	 * concludes now. A node that a newer generation revises — drawn from a
	 * shorter session, or by an older version — is lineage, not a conclusion the
	 * graph still holds, and a consumer that read it would count it twice.
	 */
	private async loadCurrentNodesCached(cache: SessionInputCache, sessionId: string): Promise<AnalysisNodeRow[]> {
		let rows = cache.currentNodes.get(sessionId);
		if (!rows) {
			const superseded = new Set(await getSupersededNodeIds(this.deps.db, sessionId));
			rows = (await this.loadSessionNodesCached(cache, sessionId)).filter((n) => !superseded.has(n.id));
			cache.currentNodes.set(sessionId, rows);
		}
		return rows;
	}

	private async loadSessionNodesCached(cache: SessionInputCache, sessionId: string): Promise<AnalysisNodeRow[]> {
		let rows = cache.sessionNodes.get(sessionId);
		if (!rows) {
			rows = await getSessionNodes(this.deps.db, sessionId);
			cache.sessionNodes.set(sessionId, rows);
		}
		return rows;
	}

	/**
	 * A session's turn pairs, built once. Keyed by session id so a sibling lookup
	 * (cross-session contrast) or an id-taking accessor (proposal-validate) reads
	 * the exact session's pairs — never another session's, which would silently
	 * corrupt content-addressed identities.
	 */
	private async turnPairsCached(cache: SessionInputCache, sessionId: string): Promise<TurnPair[]> {
		let pairs = cache.turnPairs.get(sessionId);
		if (!pairs) {
			pairs = buildTurnPairs(await this.loadMessagesCached(cache, sessionId));
			cache.turnPairs.set(sessionId, pairs);
		}
		return pairs;
	}

	// ───────────────────────── helpers ─────────────────────────

	private async resolve(analyzerId: string): Promise<ResolvedAnalyzer> {
		const analyzer = this.analyzers.get(analyzerId);
		if (!analyzer) throw new Error(`Analyzer not registered: ${analyzerId}`);
		// Shipped defaults first, then the user's overrides for this analyzer. A
		// shallow merge is deliberate: analyzer configs are flat parameter bags, and
		// a deep merge would make it ambiguous which keys the user actually set.
		const override = this.deps.configOverrides?.[analyzer.def.id];
		const configJson = override
			? { ...analyzer.defaultConfig.configJson, ...override }
			: analyzer.defaultConfig.configJson;
		const config = await resolveConfig(this.deps.db, {
			analyzerId: analyzer.def.id,
			configJson,
			label: analyzer.defaultConfig.label,
		});
		const promptBundleHash = computePromptBundleHash(Object.values(analyzer.prompts).map((p) => p.hash));
		// Resolve tier shorthands to concrete models; the resolved model is part of
		// the user's `config` identity (a model swap is an ungraded config change).
		const models = analyzer.modelsForIdentity?.(config.configJson, this.deps.modelTiers) ?? [];
		// Use the config's *content* hash (not its DB-local uuid row id) so the
		// fingerprint — and therefore every input_key/output_key — is reproducible
		// across databases and wipes.
		// A disk-loaded custom analyzer folds its source `contentHash` into identity,
		// so editing the file (code or prompt) marks its nodes stale for the `config`
		// reason and a re-run recomputes them — no manual version bump while authoring.
		// Built-in analyzers leave `contentHash` undefined and are unaffected.
		const extra = analyzer.contentHash ? [`code:${analyzer.contentHash}`] : [];
		// The assertion set (operator mutes) is `config` too: an analyzer that
		// consults a subject kind folds a hash of the *active* assertions for those
		// kinds into its config fingerprint. Muting marks its nodes stale for the
		// `config` reason, a plain fill leaves them untouched, and `--revise config`
		// recomputes them under the new recipe.
		//
		// An unmute therefore returns to the pre-mute fingerprint, by design. That is
		// safe because the mute-era conclusion is retracted when the mute is lifted
		// (#325), so the pre-mute node is the head of its lineage again; classification
		// finds it, reports `current`, and there is nothing to recompute. Hashing the
		// superseded rows as well would instead give the unmute a fingerprint of its
		// own, growing a new recipe for every mute/unmute cycle.
		// Content-addressed, so the fingerprint survives a wipe/recompute.
		if (analyzer.consultsAssertions?.length) {
			const assertions = await getActiveAssertionsForKinds(this.deps.db, analyzer.consultsAssertions);
			extra.push(`assertions:${computeAssertionFingerprint(assertions)}`);
		}
		// Setup the analyzer reads but does not own (what the host has installed, …).
		// Same category as the assertion set above: the user set it, so it is
		// `config`, and changing it marks the nodes drawn under the old setup stale.
		for (const fact of analyzer.identityExtras?.() ?? []) extra.push(fact);
		// The async form, for a fact the analyzer reads from the graph rather
		// than from the machine's setup — the corpus-wide set of learned
		// verdicts, say. A change to it is a change of `config`, so the nodes
		// drawn under the older set go stale and a `config` run revises them.
		if (analyzer.identityExtrasAsync) {
			try {
				const read: IdentityReader = async (depId) => {
					if (!analyzer.def.dependencies.includes(depId)) {
						throw new Error(
							`Analyzer '${analyzer.def.id}' read dependency '${depId}' without declaring it. ` +
								`Add '${depId}' to def.dependencies.`,
						);
					}
					return this.globalDependencyNodes(analyzer, depId);
				};
				for (const fact of await analyzer.identityExtrasAsync(read)) extra.push(fact);
			} catch {
				// An unreadable source of truth is a fact about the environment,
				// not a failure of the run. State it on the node instead.
				extra.push("graph:unknown");
			}
		}
		const configFingerprint = computeConfigFingerprint(config.configHash, models, extra);
		return { analyzer, config, promptBundleHash, configFingerprint };
	}

	/** Dependency-respecting order of registered analyzers (Kahn-style DFS). */
	topologicalSort(analyzerIds?: string[]): string[] {
		const targets = analyzerIds ?? [...this.analyzers.keys()];
		const visited = new Set<string>();
		const visiting = new Set<string>();
		const order: string[] = [];

		const visit = (id: string): void => {
			if (visited.has(id)) return;
			if (visiting.has(id)) throw new Error(`Dependency cycle detected at analyzer '${id}'`);
			const analyzer = this.analyzers.get(id);
			if (!analyzer) return;
			visiting.add(id);
			for (const dep of analyzer.def.dependencies) visit(dep);
			visiting.delete(id);
			visited.add(id);
			order.push(id);
		};

		for (const id of targets) visit(id);
		return order;
	}

	/** Expose anchored-message lookup for analyzers that need raw turn content. */
	async getAnchoredMessages(nodeId: string): Promise<MessageRow[]> {
		const ids = await getAnchoredMessageIds(this.deps.db, nodeId);
		const out: MessageRow[] = [];
		for (const id of ids) {
			const m = await getMessage(this.deps.db, id);
			if (m) out.push(m);
		}
		return out;
	}

}

/**
 * Whether a stale unit's lineage passes the run's `reviseWhere` filters.
 *
 * Matching is the untyped comparison, not the analyzer's declared schema. One
 * run walks many analyzers, and a filter that names a property one analyzer
 * declares under another type, or does not declare at all, means "this node does
 * not match", not "the run is malformed". A node with unreadable content
 * matches nothing, so the filter can only narrow a revise, never widen it.
 *
 * The latest node is asked first. When it does not match and the unit is stale
 * for a *version* reason, the earlier nodes of the same lineage are asked too: a
 * version bump is the reason this filter exists, and the latest node was drawn
 * by the old version, which copied that version's vocabulary into it. A category
 * that an intervening generation carried and the latest one lost is still
 * evidence the bump can move, and leaving it out strands the unit below the
 * current version until a whole-corpus revise (#391). A unit stale for `config`
 * alone gets no such reach: its latest node already holds the current version,
 * so an earlier generation describes a conclusion the current logic has settled.
 */
async function priorMatches(
	db: AsyncDatabase,
	analyzerId: string,
	unit: ClassifiedUnit,
	reviseWhere: readonly FilterSpec[],
): Promise<boolean> {
	if (reviseWhere.length === 0) return true;
	if (contentMatches(unit.priorContentJson, reviseWhere)) return true;
	const versionStale = unit.reasons.some((r) => r === "major" || r === "minor");
	if (!versionStale) return false;
	const versions = await getNodeVersions(db, analyzerId, unit.unit.sourceSetHash);
	return versions.some((v) => v.id !== unit.priorNodeId && contentMatches(v.content_json, reviseWhere));
}

/** Whether stored node content matches every filter. Unreadable content matches nothing. */
function contentMatches(contentJson: string | undefined, reviseWhere: readonly FilterSpec[]): boolean {
	if (contentJson === undefined) return false;
	let content: unknown;
	try {
		content = JSON.parse(contentJson);
	} catch {
		return false;
	}
	if (content === null || typeof content !== "object" || Array.isArray(content)) return false;
	return contentMatchesFilters(content as Record<string, unknown>, [...reviseWhere], undefined);
}

/** One unit that failed in a run, as the run record reports it. */
const UnitFailure = Type.Object({
	anchorRef: Type.String(),
	errorClass: Type.String(),
	message: Type.String(),
});
type UnitFailure = Static<typeof UnitFailure>;

/** How many failed units a run record lists before it summarises the rest. */
const MAX_LISTED_FAILURES = 5;
/** Longest message a run record keeps per failed unit. */
const MAX_FAILURE_MESSAGE = 300;

/**
 * The class of a thrown value: the constructor name of an `Error`, or the
 * `typeof` of anything else that was thrown.
 */
function errorClassOf(err: unknown): string {
	if (err instanceof Error) return err.constructor.name || err.name || "Error";
	return typeof err;
}

/**
 * A partial run's `error_message`: how many of the units it attempted failed,
 * then each failed unit's anchor, error class, and message. The error nodes keep
 * the full messages; this is the record a reader of `analysis_runs` sees first.
 */
function describeUnitFailures(failures: readonly UnitFailure[], attempted: number): string {
	const listed = failures.slice(0, MAX_LISTED_FAILURES).map((f) => {
		const message = f.message.length > MAX_FAILURE_MESSAGE ? `${f.message.slice(0, MAX_FAILURE_MESSAGE)}…` : f.message;
		return `${f.anchorRef}: ${f.errorClass}: ${message}`;
	});
	const more = failures.length - listed.length;
	if (more > 0) listed.push(`and ${more} more`);
	return `${failures.length} of ${attempted} units failed: ${listed.join("; ")}`;
}

/**
 * Is this failure about how the run is *configured* rather than about the unit?
 *
 * The distinction matters because the two want opposite handling. A unit-level
 * failure — a rate limit, a truncated response, one malformed reply — should be
 * recorded and stepped over, so the rest of the work still happens. A
 * configuration failure will recur identically on every remaining unit, so
 * stepping over it just multiplies one mistake into thousands of error nodes.
 *
 * Matched on message text because these arrive as plain `Error`s from the model
 * registry and credential layers, which have no error codes to key on. The list
 * is deliberately narrow: anything unrecognised is treated as unit-level, which
 * is the safe default — it keeps working rather than stopping early.
 */
function isConfigurationFault(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	return (
		err.message.includes("Model not found in Pi registry") ||
		err.message.includes("No credentials for") ||
		err.message.startsWith("Invalid model spec") ||
		err.message.includes("without declaring it")
	);
}

/**
 * Did this insert lose a race to a node with the same recipe? A unique violation
 * on `input_key` means a peer produced the identical recipe first, which under
 * the framework's identity contract is the *same* work — not a failure.
 */
function isDuplicateInputKey(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const code = (err as { code?: string }).code;
	return code === "SQLITE_CONSTRAINT_UNIQUE" && err.message.includes("analysis_nodes.input_key");
}

async function db_loadMessages(db: AsyncDatabase, sessionId: string): Promise<MessageRow[]> {
	// Static SQL (two adjacent string literals) — stable text, so safe to cache.
	// The full message shape (including model and cost_usd) is carried so every
	// downstream per-message-cost consumer sees the recorded value. Cost is
	// money and is never guessed: an unrecorded cost stays null here, not a
	// silent 0 (see src/sync/parser.ts extractCostUsd).
	return (await prep(db,
			"SELECT id, session_id, parent_id, timestamp, role, content_text, content_thinking, tool_calls, tool_results, model, cost_usd, stop_reason, error_message, provider_message_id " +
			"FROM messages WHERE session_id = ? ORDER BY rowid ASC",
		)
		.all(sessionId)) as MessageRow[];
}
