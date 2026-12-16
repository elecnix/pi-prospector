import type { AsyncDatabase } from "./async-db.js";

/**
 * All SQL for the wire store: the recorded request and response bodies a source
 * keeps beside its sessions, stored as a graph of blocks (see `src/sync/wire-store.ts`).
 */

/** One recorded body, as a source hands it to the sync. */
export interface WireRecordInsert {
	/** The source's own id for the body. A second record with the same id is not stored. */
	id: string;
	/** The session the body belongs to, as the source keys it, or null when the source knows none. */
	session_id: string | null;
	source: string;
	/** What the body is, in the source's words, such as `request` or `response`. */
	kind: string;
	/**
	 * The sequence the body extends. Records of one chain are successive versions of
	 * one growing body, such as the requests of one session to one endpoint, and a
	 * record is stored as its difference from an earlier record of its chain.
	 */
	chain: string;
	timestamp: string | null;
	bytes: Uint8Array;
}

/** A stored record's row, without the caller's bytes. */
export interface WireRecordRow {
	id: string;
	parent_id: string | null;
	keep_head: number;
	keep_tail: number;
	piece_count: number;
	depth: number;
	codec: string;
	layout: Buffer;
	size: number;
	sha256: Buffer;
}

export interface WireBlockRow {
	hash: Buffer;
	size: number;
	codec: string;
	data: Buffer;
}

/** A BLOB as it crosses the worker boundary: a Uint8Array, seen here as a Buffer over the same bytes. */
function asBuffer(v: unknown): Buffer {
	if (Buffer.isBuffer(v)) return v;
	if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
	if (Array.isArray(v)) return Buffer.from(v as number[]);
	throw new TypeError(`wire store: expected a BLOB, got ${typeof v}`);
}

export async function hasWireRecord(db: AsyncDatabase, id: string): Promise<boolean> {
	return (await db.prepare("SELECT 1 FROM wire_records WHERE id = ?").get(id)) !== undefined;
}

/** The least string above every string that starts with `prefix`, or undefined when there is none. */
function prefixEnd(prefix: string): string | undefined {
	const points = [...prefix];
	while (points.length > 0) {
		const last = points.pop()!.codePointAt(0)!;
		if (last === 0x10ffff) continue;
		// The surrogate range holds no character, so U+D7FF is followed by U+E000.
		return points.join("") + String.fromCodePoint(last === 0xd7ff ? 0xe000 : last + 1);
	}
	return undefined;
}

/** The ids of every stored record whose id starts with `prefix`, for a source that checks what it already holds. */
export async function wireRecordIdsWithPrefix(db: AsyncDatabase, prefix: string): Promise<Set<string>> {
	// A range over the primary key. SQLite compares text by its UTF-8 bytes, which order
	// as code points do, so every id that starts with the prefix sorts below the prefix
	// with its last code point raised, and no other id does.
	const end = prefixEnd(prefix);
	const rows = (await (end === undefined
		? db.prepare("SELECT id FROM wire_records WHERE id >= ?").all(prefix)
		: db.prepare("SELECT id FROM wire_records WHERE id >= ? AND id < ?").all(prefix, end))) as Array<{ id: string }>;
	return new Set(rows.map((r) => r.id));
}

export async function getWireRecordRow(db: AsyncDatabase, id: string): Promise<WireRecordRow | undefined> {
	const row = (await db
		.prepare("SELECT id, parent_id, keep_head, keep_tail, piece_count, depth, codec, layout, size, sha256 FROM wire_records WHERE id = ?")
		.get(id)) as (Omit<WireRecordRow, "layout" | "sha256"> & { layout: unknown; sha256: unknown }) | undefined;
	if (!row) return undefined;
	return { ...row, layout: asBuffer(row.layout), sha256: asBuffer(row.sha256) };
}

/** The latest records of a chain, newest first: the candidates a new record of that chain may extend. */
export async function recentChainRecords(db: AsyncDatabase, chain: string, limit: number): Promise<Array<{ id: string; depth: number }>> {
	return (await db
		.prepare("SELECT id, depth FROM wire_records WHERE chain = ? ORDER BY timestamp DESC, rowid DESC LIMIT ?")
		.all(chain, limit)) as Array<{ id: string; depth: number }>;
}

export async function insertWireRecord(
	db: AsyncDatabase,
	r: Omit<WireRecordInsert, "bytes"> & Omit<WireRecordRow, "id">,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO wire_records (id, session_id, source, kind, chain, timestamp, parent_id, keep_head, keep_tail, piece_count, depth, codec, layout, size, sha256)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(r.id, r.session_id, r.source, r.kind, r.chain, r.timestamp, r.parent_id, r.keep_head, r.keep_tail, r.piece_count, r.depth, r.codec, r.layout, r.size, r.sha256);
}

export async function deleteWireRecord(db: AsyncDatabase, id: string): Promise<void> {
	await db.prepare("DELETE FROM wire_records WHERE id = ?").run(id);
}

export async function hasWireBlock(db: AsyncDatabase, hash: Buffer): Promise<boolean> {
	return (await db.prepare("SELECT 1 FROM wire_blocks WHERE hash = ?").get(hash)) !== undefined;
}

export async function insertWireBlock(db: AsyncDatabase, b: WireBlockRow): Promise<void> {
	await db.prepare("INSERT OR IGNORE INTO wire_blocks (hash, size, codec, data) VALUES (?, ?, ?, ?)").run(b.hash, b.size, b.codec, b.data);
}

/** Read the blocks with these hashes; a hash the store lacks is absent from the map. */
export async function getWireBlocks(db: AsyncDatabase, hashes: readonly Buffer[]): Promise<Map<string, WireBlockRow>> {
	const out = new Map<string, WireBlockRow>();
	const unique = [...new Map(hashes.map((h) => [h.toString("hex"), h])).values()];
	const CHUNK = 500;
	for (let i = 0; i < unique.length; i += CHUNK) {
		const part = unique.slice(i, i + CHUNK);
		const rows = (await db
			.prepare(`SELECT hash, size, codec, data FROM wire_blocks WHERE hash IN (${part.map(() => "?").join(",")})`)
			.all(...part)) as Array<{ hash: unknown; size: number; codec: string; data: unknown }>;
		for (const r of rows) {
			const hash = asBuffer(r.hash);
			out.set(hash.toString("hex"), { hash, size: r.size, codec: r.codec, data: asBuffer(r.data) });
		}
	}
	return out;
}

/** The ids of the stored records, oldest first, narrowed to one source or to records since a time. */
export async function wireRecordIds(db: AsyncDatabase, filter: { source?: string; since?: string } = {}): Promise<string[]> {
	const where: string[] = [];
	const params: string[] = [];
	if (filter.source) {
		where.push("source = ?");
		params.push(filter.source);
	}
	if (filter.since) {
		where.push("timestamp >= ?");
		params.push(filter.since);
	}
	const sql = `SELECT id FROM wire_records ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY timestamp, rowid`;
	return ((await db.prepare(sql).all(...params)) as Array<{ id: string }>).map((r) => r.id);
}

/** What the wire store holds: bodies as recorded, and the bytes it spends on them. */
export interface WireStats {
	records: number;
	/** The bodies' own size, summed. */
	rawBytes: number;
	blocks: number;
	/** Stored block bytes, after compression. */
	blockBytes: number;
	/** Stored layout bytes, after compression. */
	layoutBytes: number;
}

export async function wireStats(db: AsyncDatabase, filter: { source?: string } = {}): Promise<WireStats> {
	const where = filter.source ? "WHERE source = ?" : "";
	const params = filter.source ? [filter.source] : [];
	const r = (await db
		.prepare(`SELECT COUNT(*) AS records, COALESCE(SUM(size), 0) AS rawBytes, COALESCE(SUM(LENGTH(layout)), 0) AS layoutBytes FROM wire_records ${where}`)
		.get(...params)) as { records: number; rawBytes: number; layoutBytes: number };
	const b = (await db.prepare("SELECT COUNT(*) AS blocks, COALESCE(SUM(LENGTH(data)), 0) AS blockBytes FROM wire_blocks").get()) as {
		blocks: number;
		blockBytes: number;
	};
	return { records: r.records, rawBytes: r.rawBytes, blocks: b.blocks, blockBytes: b.blockBytes, layoutBytes: r.layoutBytes };
}
