import { type AsyncDatabase } from "../db/async-db.js";
import { insertMessageExtras, upsertSessionEvent } from "../db/extras-queries.js";
import * as v8 from "node:v8";
import { SyncFault, faultClassOf } from "./faults.js";
import { getSessionRow, upsertSession, getCursor, updateCursor, updateMessageCount, insertMessage, countMessages, upsertBackgroundTask, type MessageInsert } from "../db/queries.js";
import { indexSessionTerms } from "../db/keyword-queries.js";
import { addTwinKeys, getTwin, getTwinCursor, twinKeysOf, updateTwinCursor, type TwinRow } from "../db/twin-queries.js";
import { Twins } from "./twins.js";
import type { DiscoverOptions } from "./scanner.js";
import { ingestSubagentArtifacts } from "./subagent-artifacts.js";
import type { SourceSyncSummary, SyncResult } from "../types.js";
import type { ParsedSession, SessionSourceAdapter } from "./adapter.js";
import { putWireRecord } from "./wire-store.js";
import type { WireRecordInsert } from "../db/wire-queries.js";

/**
 * Ingest every session discovered by the given adapters.
 *
 * Each adapter owns discovery and parsing for its source. The sync loop
 * handles cursor checks, transaction wrapping, cursor updates, and error
 * recording — the adapter owns only source-specific logic.
 *
 * Previously took two filesystem paths and dispatched on a closed
 * `SessionSource` enum. Now takes adapters and lets each adapter define
 * its own discovery and parsing strategy (#138).
 *
 * An optional `opts` scope narrows the ingest to a project or harness — the
 * fresh-install escape hatch that keeps a one-project sync from paying for
 * every session on disk. The harness filter selects whole adapters; the
 * project filter applies to whatever each selected adapter discovered.
 */
/** A file the run starts or finishes, for a log that names the file being read. */
export interface FileEvent {
	phase: "start" | "finish";
	file: string;
	source: string;
	size: number;
}

export interface SyncOptions {
	/**
	 * Other prospector databases whose sessions count as primary when a secondary
	 * source's session is checked for a twin. Each is opened read-only.
	 */
	twinIndexes?: string[];
	reread?: boolean;
	/** Called as each file starts and finishes. */
	onFile?: (event: FileEvent) => void;
	/** Heap use, in bytes, past which a batched file stops with the class `heap-budget`. Default: 70% of the heap limit. */
	heapBudgetBytes?: number;
	/** Largest file a source that reads whole files may take. Default 1 GiB. */
	maxWholeFileBytes?: number;
}

const MAX_WHOLE_FILE_BYTES = 1024 * 1024 * 1024;

function heapUsed(): number {
	return v8.getHeapStatistics().used_heap_size;
}

function heapBudget(): number {
	return Math.floor(v8.getHeapStatistics().heap_size_limit * 0.7);
}

async function* singleBatch(read: Promise<ParsedSession>): AsyncGenerator<ParsedSession> {
	yield await read;
}

/** The session columns a read may change, not counting the cursor and the counts that every read moves. */
const SESSION_FIELDS = ["file_path", "project", "source", "cwd", "parent_session", "parent_kind", "started_at", "name", "tool_inventory", "host"] as const;

export async function runSync(
	db: AsyncDatabase,
	adapters: SessionSourceAdapter[],
	opts?: DiscoverOptions & SyncOptions,
): Promise<SyncResult> {
	const result: SyncResult = {
		bySource: {},
		sessionsProcessed: 0,
		sessionsSkipped: 0,
		messagesInserted: 0,
		forksResolved: 0,
		subagentRunsProcessed: 0,
		subagentRunsSkipped: 0,
		errors: [],
	};

	const active = opts?.source ? adapters.filter((a) => a.source === opts.source) : adapters;

	// The same file may be claimed by more than one adapter — e.g. the shared
	// walker now recurses into nested run directories (#157) while an opt-in
	// "pi-subagent" adapter also discovers them for their richer parent linkage.
	// Within one sync invocation the first claim wins and later duplicates are
	// skipped: syncing one file twice would double-insert its messages under two
	// source tags. Cheap identity guard; cross-run duplication stays impossible
	// because cursors are keyed by file path.
	const claimed = new Set<string>();
	const summary = (source: string): SourceSyncSummary =>
		(result.bySource[source] ??= { visited: 0, sessionsAdded: 0, messagesAdded: 0, sessionFieldsChanged: 0, extrasAdded: 0, eventsAdded: 0, rebuiltSkipped: 0, headersRecovered: 0, wireAdded: 0, wireStoredWhole: 0, twinsLinked: 0, twinCopiesDropped: 0, twinCopiesKept: 0, errors: {} });

	// Every loaded adapter, not only the ones this run reads: a run that reads only a primary
	// source still sweeps the copies a secondary source stored earlier.
	const twins = await Twins.open(db, adapters, opts?.twinIndexes ?? [], result.errors);
	try {
		for (const adapter of active) {
			for (const disc of await adapter.discover()) {
				try {
					if (claimed.has(disc.filePath)) continue;
					if (opts?.project && disc.project !== opts.project) continue;
					claimed.add(disc.filePath);

					// A session of a secondary source stored as a link to its twin has no session row;
					// its cursor is on the link.
					const secondary = twins?.isSecondary(adapter.source) === true;
					const cursor = (await getCursor(db, disc.filePath)) ?? (secondary ? await getTwinCursor(db, disc.filePath) : undefined);

					// Skip unchanged files
					// `reread` ignores the cursor: it is how a session indexed before the extras
					// existed gains them. Messages insert with INSERT OR IGNORE, so a message
					// already stored keeps its row.
					if (!opts?.reread && cursor && cursor.last_modified >= disc.mtime) {
						result.sessionsSkipped++;
						continue;
					}

					// `visited` counts files examined: read or attempted, not skipped as unchanged. A file
					// that fails its read counts here and in `errors`.
					summary(disc.source).visited++;
					const sum = summary(disc.source);
					const startLine = opts?.reread ? 0 : (cursor?.last_line ?? 0);
					opts?.onFile?.({ phase: "start", file: disc.filePath, source: disc.source, size: disc.size });

					// A source that cannot read in batches holds the whole file in memory; one too large for
					// that ends as a classified error for this file, never a crash of the run.
					if (!adapter.readBatches && disc.size > (opts?.maxWholeFileBytes ?? MAX_WHOLE_FILE_BYTES)) {
						throw new SyncFault("file-too-large-for-adapter", `${disc.filePath} is ${disc.size} bytes and its source reads a whole file at once`);
					}
					const batches: AsyncGenerator<ParsedSession> = adapter.readBatches ? adapter.readBatches(disc, startLine) : singleBatch(adapter.read(disc, startLine));

					// The file is imported batch by batch, each batch in its own transaction that also
					// advances the cursor. A failure partway therefore keeps the batches already written and
					// the cursor at the end of the last one, and the next sync resumes from there. The file's
					// `last_modified` moves only with the final batch, so an unfinished file is read again.
					let existingBefore: Record<string, unknown> | undefined;
					let sessionId = "";
					let first = true;
					let rebuiltFile = false;
					let inserted = 0;
					let extrasAdded = 0;
					let eventsAdded = 0;
					let wireAdded = 0;
					let wireWhole = 0;
					let forks = 0;
					let twin: TwinRow | undefined;
					let twinOutcome: "linked" | "dropped" | "kept" | undefined;
					const storeWire = async (records: ParsedSession["wire"]) => {
						// Recorded bodies, in the order their chains grew, so each extends the one before it.
						for (const w of wireInOrder(records)) {
							const stored = await putWireRecord(db, w);
							if (stored !== "exists") wireAdded++;
							if (stored === "stored-whole") wireWhole++;
						}
					};
					const budget = opts?.heapBudgetBytes ?? heapBudget();
					for await (const parsed of batches) {
						if (first) {
							sessionId = parsed.session.id;
							existingBefore = await getSessionRow(db, sessionId);
							rebuiltFile = Boolean(parsed.rebuilt);
							if (parsed.headerRecovered) sum.headersRecovered++;
						}
						const isLast = parsed.lastBatch !== false;
						// The host travels with the adapter, not with the transcript: a mirrored tree keeps
						// the host name of the machine that wrote it, and a local root gets this machine.
						if (adapter.host) parsed.session.host = adapter.host;
						// Only the final batch stamps the file as read. Before that the stamp is 0, even for a file
						// already indexed: an interrupted re-read must not leave it looking current.
						parsed.session.last_modified = isLast ? disc.mtime : 0;
						if (secondary && twins) {
							if (first) twin = await getTwin(db, sessionId);
							const match = twin ? undefined : await twins.find(twinKeysOf(parsed.messages));
							if (match) {
								const outcome = await twins.link(sessionId, adapter.source, disc.filePath, match);
								twin = await getTwin(db, sessionId);
								twinOutcome = outcome === "kept" ? "kept" : existingBefore ? "dropped" : "linked";
								if (outcome === "dropped") {
									// What this read had stored of the copy went with it.
									inserted = 0;
									extrasAdded = 0;
									eventsAdded = 0;
								}
							}
						}
						const linked = twin?.state === "linked";
						const keepOnly = rebuiltFile && existingBefore !== undefined;
						const write = db.transaction(async () => {
							// A session stored as a link keeps its recorded bodies and its cursor, and no copy.
							if (linked) {
								await storeWire(parsed.wire);
								await updateTwinCursor(db, sessionId, parsed.processedCount, parsed.session.last_modified);
								return;
							}
							// A rebuild an export wrote is never a source of session fields, extras, events or a
							// cursor. Messages it holds that the index lacks still insert, and a session the index
							// has never seen is created from it so it is not lost.
							if (!keepOnly) await upsertSession(db, parsed.session);
							const stored: MessageInsert[] = [];
							for (const m of parsed.messages) {
								if (await insertMessage(db, m)) {
									inserted++;
									stored.push(m);
								}
							}
							// The terms of the messages this batch stored join the term index in the same
							// transaction, so a session's keywords and every other session's ranking move
							// with the messages and need no rebuild. A message already stored is not counted again.
							await indexSessionTerms(db, stored);
							await addTwinKeys(db, stored);
							if (keepOnly) {
								// The count is derived from the stored rows, not a field taken from the rebuild.
								await updateMessageCount(db, sessionId, await countMessages(db, sessionId));
								return;
							}
							// `rebuilt` belongs to the whole file, so the first batch decides it for every batch.
							if (!rebuiltFile) {
								for (const x of parsed.extras ?? []) if (await insertMessageExtras(db, x, sessionId)) extrasAdded++;
								for (const ev of parsed.events ?? []) if (await upsertSessionEvent(db, ev)) eventsAdded++;
							}
							// A backgrounded call's completion record, when the source has one. Same transaction
							// as the messages: the completion is a fact about a call in this session.
							for (const t of parsed.backgroundTasks ?? []) await upsertBackgroundTask(db, t);
							await storeWire(parsed.wire);
							await updateCursor(db, sessionId, parsed.processedCount, parsed.session.last_modified);
							await updateMessageCount(db, sessionId, await countMessages(db, sessionId));
						});
						await write();
						forks += parsed.forksResolved;
						first = false;
						// Nothing of a batch is kept: its arrays go out of scope here. A file that would still
						// outgrow the heap stops with a classified error; what it wrote is committed.
						if (!isLast && heapUsed() > budget) {
							throw new SyncFault("heap-budget", `${disc.filePath}: the heap passed its budget after ${parsed.processedCount} lines; the next sync resumes there`);
						}
					}
					const now = sessionId ? await getSessionRow(db, sessionId) : undefined;
					opts?.onFile?.({ phase: "finish", file: disc.filePath, source: disc.source, size: disc.size });

					sum.messagesAdded += inserted;
					result.messagesInserted += inserted;
					if (twinOutcome === "linked") sum.twinsLinked++;
					else if (twinOutcome === "dropped") sum.twinCopiesDropped++;
					else if (twinOutcome === "kept") sum.twinCopiesKept++;
					if (rebuiltFile && existingBefore) {
						sum.rebuiltSkipped++;
						continue;
					}
					sum.extrasAdded += extrasAdded;
					sum.eventsAdded += eventsAdded;
					sum.wireAdded += wireAdded;
					sum.wireStoredWhole += wireWhole;
					// A session stored as a link has no session row to add or change.
					if (twin?.state !== "linked") {
						if (!existingBefore) sum.sessionsAdded++;
						else if (now && SESSION_FIELDS.some((k) => existingBefore![k] !== now[k])) sum.sessionFieldsChanged++;
					}
					result.sessionsProcessed++;
					result.forksResolved += forks;
				} catch (err) {
					result.errors.push(`${disc.filePath}: ${err instanceof Error ? err.message : String(err)}`);
					const errors = summary(disc.source).errors;
					const faultClass = faultClassOf(err);
					errors[faultClass] = (errors[faultClass] ?? 0) + 1;
				}
			}
		}

		// Copies of a secondary source stored before their twin arrived, in this run or an
		// earlier one, go once the run's primary sessions are in the index.
		try {
			await twins?.sweep((source, outcome) => {
				if (outcome === "dropped") summary(source).twinCopiesDropped++;
				else summary(source).twinCopiesKept++;
			});
		} catch (err) {
			result.errors.push(`twin sweep failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	} finally {
		await twins?.close();
	}

	// Parent links a source can only resolve against the whole index, after every
	// file of the run is in it. Run inside the sync so the run leaves no link a
	// later command has to repair. A repair that fails is recorded like the other
	// errors of the run rather than thrown: its files are already committed, so the
	// ingest succeeded, and the next command's migration runs the repair again.
	for (const adapter of active) {
		if (!adapter.linkParents) continue;
		try {
			await adapter.linkParents(db);
		} catch (err) {
			result.errors.push(`${adapter.source}: parent link repair failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	// Child-run artifact metadata, beside the sessions it belongs to. Ingested in
	// the same pass — and under the same project scope — so one `/prospect-sync`
	// fills everything the analyzers read, and a spawn-level child failure is in
	// the index by the time anyone looks for it. Each adapter that owns an
	// artifacts root contributes its own; a harness filter that drops the owning
	// adapter drops its artifacts with it.
	for (const adapter of active) {
		if (!adapter.artifactsRoot) continue;
		const artifacts = await ingestSubagentArtifacts(db, adapter.artifactsRoot, opts?.project);
		result.subagentRunsProcessed += artifacts.processed;
		result.subagentRunsSkipped += artifacts.skipped;
		result.errors.push(...artifacts.errors);
	}

	return result;
}

/** A batch's wire records by chain, then time, then id: the order in which each record can extend the last. */
function wireInOrder(records: WireRecordInsert[] | undefined): WireRecordInsert[] {
	if (!records || records.length === 0) return [];
	return [...records].sort((a, b) => cmp(a.chain, b.chain) || cmp(a.timestamp ?? "", b.timestamp ?? "") || cmp(a.id, b.id));
}

function cmp(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export { runSync as sync };
