/**
 * Finding the twin of a secondary source's session, so each conversation is stored once.
 *
 * A secondary source records sessions that a primary source may also hold, such as
 * a gateway that logs the requests of a local harness. Its session is matched by twin
 * keys (`src/db/twin-queries.ts`) against the primary sessions of this database and of
 * each twin index, another prospector database opened read-only. A session with a
 * twin is stored as a link plus its wire records. A copy stored before its twin
 * arrived is dropped by the sweep, which reads the primary messages added since the
 * last sync and looks their keys up among the stored copies.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import { openAsyncDatabase, type AsyncDatabase } from "../db/async-db.js";
import {
	assistantMessagesAfter,
	dropSessionCopy,
	findTwinSession,
	getSweep,
	getTwin,
	hasSessionsOf,
	hasTwinKeys,
	keptTwins,
	maxMessageRowid,
	messageTwinKeys,
	putTwin,
	sessionsWithTwinKeys,
	setSweep,
	SWEEP_PAGE,
	type DropOutcome,
} from "../db/twin-queries.js";
import type { SessionSourceAdapter } from "./adapter.js";

export interface TwinMatch {
	twinSessionId: string;
	/** The twin index the twin is in, or '' for this database. */
	twinIndex: string;
}

interface Corpus {
	/** The twin index's path, or '' for this database. */
	name: string;
	db: AsyncDatabase;
}

/** What the sweep did to one stored copy. */
export type SweepOutcome = "dropped" | "kept";

export class Twins {
	private constructor(
		private readonly db: AsyncDatabase,
		/** The source tags of the loaded secondary sources. */
		readonly secondary: readonly string[],
		private readonly corpora: readonly Corpus[],
	) {}

	/**
	 * The twin finder for a run, or undefined when no loaded adapter is secondary.
	 * A twin index that is missing or has no twin keys is reported in `errors` and
	 * left out: the sessions it would have matched are stored in full. Its sweep mark
	 * goes back to the start, because the twins of those sessions may sit in rows an
	 * earlier sweep already passed, so the sweep drops them once the index can be read.
	 */
	static async open(db: AsyncDatabase, adapters: readonly SessionSourceAdapter[], indexes: readonly string[], errors: string[]): Promise<Twins | undefined> {
		const secondary = [...new Set(adapters.filter((a) => a.secondary === true).map((a) => a.source))];
		if (secondary.length === 0) return undefined;
		const corpora: Corpus[] = [{ name: "", db }];
		const unusable = async (file: string, error: string): Promise<void> => {
			errors.push(error);
			await setSweep(db, file, 0);
		};
		for (const raw of indexes) {
			const file = raw.replace(/^~(?=$|\/)/, os.homedir());
			if (!fs.existsSync(file)) {
				await unusable(file, `twin index ${file} does not exist, so no session was checked against it`);
				continue;
			}
			let other: AsyncDatabase | undefined;
			try {
				other = openAsyncDatabase(file, { readonly: true });
				if (!(await hasTwinKeys(other))) {
					await other.close();
					await unusable(file, `twin index ${file} has no twin keys, so no session was checked against it; open it once with this version to build them`);
					continue;
				}
				corpora.push({ name: file, db: other });
			} catch (err) {
				await other?.close().catch(() => undefined);
				await unusable(file, `twin index ${file} could not be read: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		return new Twins(db, secondary, corpora);
	}

	isSecondary(source: string): boolean {
		return this.secondary.includes(source);
	}

	/** The primary session, in this database or a twin index, that holds one of `keys`. */
	async find(keys: readonly string[]): Promise<TwinMatch | undefined> {
		if (keys.length === 0) return undefined;
		for (const c of this.corpora) {
			const id = await findTwinSession(c.db, keys, this.secondary);
			if (id !== undefined) return { twinSessionId: id, twinIndex: c.name };
		}
		return undefined;
	}

	/**
	 * Record the twin of a stored session: drop its copy and keep a link, or keep the
	 * copy when analysis output refers to it. Returns what happened to the copy.
	 */
	async link(sessionId: string, source: string, filePath: string, match: TwinMatch): Promise<DropOutcome["outcome"]> {
		return this.db.transaction(async () => {
			const drop = await dropSessionCopy(this.db, sessionId);
			// No copy and a link already: an earlier key of the same sweep linked it.
			if (drop.outcome === "absent" && (await getTwin(this.db, sessionId))) return drop.outcome;
			await putTwin(this.db, {
				session_id: sessionId,
				source,
				file_path: drop.outcome === "absent" ? filePath : drop.file_path,
				twin_session_id: match.twinSessionId,
				twin_index: match.twinIndex,
				state: drop.outcome === "kept" ? "kept" : "linked",
				last_line: drop.outcome === "absent" ? 0 : drop.last_line,
				last_modified: drop.outcome === "absent" ? 0 : drop.last_modified,
			});
			return drop.outcome;
		})();
	}

	/**
	 * Drop the stored copies whose twin arrived since the last sync: first the copies
	 * kept for their analysis output, then the copies whose keys the primary messages
	 * added since the last sweep carry.
	 */
	async sweep(report: (source: string, outcome: SweepOutcome) => void): Promise<void> {
		for (const kept of await keptTwins(this.db)) {
			const outcome = await this.link(kept.session_id, kept.source, kept.file_path, { twinSessionId: kept.twin_session_id, twinIndex: kept.twin_index });
			if (outcome === "dropped") report(kept.source, "dropped");
		}
		const copies = await hasSessionsOf(this.db, this.secondary);
		for (const c of this.corpora) {
			const upTo = await maxMessageRowid(c.db);
			let after = await getSweep(this.db, c.name);
			// A messages table that shrank below the mark was rebuilt: search it again from the start.
			if (after > upTo) after = 0;
			while (copies && after < upTo) {
				const rows = await assistantMessagesAfter(c.db, after, upTo, this.secondary);
				const primaryOf = new Map<string, string>();
				for (const r of rows) for (const k of messageTwinKeys(r)) if (!primaryOf.has(k)) primaryOf.set(k, r.session_id);
				const seen = new Set<string>();
				for (const hit of await sessionsWithTwinKeys(this.db, [...primaryOf.keys()], this.secondary)) {
					if (seen.has(hit.session_id)) continue;
					seen.add(hit.session_id);
					if ((await getTwin(this.db, hit.session_id))?.state === "kept") continue;
					const outcome = await this.link(hit.session_id, hit.source, "", { twinSessionId: primaryOf.get(hit.key)!, twinIndex: c.name });
					if (outcome !== "absent") report(hit.source, outcome);
				}
				if (rows.length < SWEEP_PAGE) break;
				after = rows[rows.length - 1]!.rowid;
			}
			await setSweep(this.db, c.name, upTo);
		}
	}

	async close(): Promise<void> {
		for (const c of this.corpora) if (c.db !== this.db) await c.db.close();
	}
}
