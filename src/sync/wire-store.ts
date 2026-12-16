/**
 * The wire store: recorded request and response bodies, kept as a graph.
 *
 * A body is cut into pieces (`wire-pieces.ts`). Each large piece is a block,
 * stored once by its SHA-256 and compressed, whichever record holds it. A record
 * is stored as a layout: the list of pieces that rebuild it, as block hashes and
 * small inline literals. A record usually extends an earlier record of its chain
 * (the session's previous request), so its row holds only what differs: how many
 * of the parent's pieces it keeps at the start and at the end, and the new
 * pieces between. A session of 2 MB requests therefore stores each turn's new
 * blocks plus a short layout, not another 2 MB.
 *
 * Reading a record walks its parents back to a root, composes the layout, joins
 * the blocks, and checks the result against the SHA-256 stored for the record.
 * A store that cannot give back the recorded bytes says so, never a near copy.
 */
import { createHash } from "node:crypto";
import type { AsyncDatabase } from "../db/async-db.js";
import {
	deleteWireRecord,
	getWireBlocks,
	getWireRecordRow,
	hasWireBlock,
	hasWireRecord,
	insertWireBlock,
	insertWireRecord,
	recentChainRecords,
	type WireRecordInsert,
} from "../db/wire-queries.js";
import { compressWire, decompressWire } from "./wire-codec.js";
import { commonEnds, decodeLayout, encodeLayout, layoutPiece, pieceKey, splitWire, type LayoutPiece, type SplitOptions, type WirePiece } from "./wire-pieces.js";

/** A record whose chain of parents is this long starts a new root, so a read never walks further. */
export const WIRE_MAX_DEPTH = 64;

/** How many of a chain's latest records a new record compares itself with to pick its parent. */
const PARENT_CANDIDATES = 4;

/** Composed layouts kept per database, so the next record of a chain finds its parent without a walk. */
const LAYOUT_CACHE_SIZE = 64;

export interface PutWireOptions extends SplitOptions {
	maxDepth?: number;
}

/** `stored-whole`: the layered layout did not compose back to the body, so the body was stored as one block. */
export type PutWireResult = "stored" | "stored-whole" | "exists";

interface Composed {
	pieces: LayoutPiece[];
	keys: string[];
}

const caches = new WeakMap<AsyncDatabase, Map<string, Composed>>();

function cacheFor(db: AsyncDatabase): Map<string, Composed> {
	let c = caches.get(db);
	if (!c) {
		c = new Map();
		caches.set(db, c);
	}
	return c;
}

function remember(db: AsyncDatabase, id: string, composed: Composed): void {
	const c = cacheFor(db);
	c.delete(id);
	c.set(id, composed);
	while (c.size > LAYOUT_CACHE_SIZE) c.delete(c.keys().next().value as string);
}

/** Whether the pieces concatenate to the body, byte for byte, so a layout of them can rebuild it. */
function cutIsExact(pieces: readonly WirePiece[], body: Buffer): boolean {
	let at = 0;
	for (const p of pieces) {
		if (at + p.bytes.length > body.length || !body.subarray(at, at + p.bytes.length).equals(p.bytes)) return false;
		at += p.bytes.length;
	}
	return at === body.length;
}

function sha256(bytes: Uint8Array): Buffer {
	return createHash("sha256").update(bytes).digest();
}

/** The full layout of a stored record, composed from its chain of parents. */
async function composedLayout(db: AsyncDatabase, id: string): Promise<Composed | undefined> {
	const cache = cacheFor(db);
	const hit = cache.get(id);
	if (hit) return hit;
	const rows = [];
	let base: Composed | undefined;
	let cur: string | null = id;
	while (cur !== null) {
		const cached = cache.get(cur);
		if (cached) {
			base = cached;
			break;
		}
		const row = await getWireRecordRow(db, cur);
		if (!row) {
			if (cur === id) return undefined;
			throw new Error(`wire store: record ${id} extends ${cur}, which the store does not hold`);
		}
		rows.push(row);
		// A write never puts a record deeper than WIRE_MAX_DEPTH, so a longer walk is a corrupt chain.
		if (rows.length > WIRE_MAX_DEPTH + 1) throw new Error(`wire store: record ${id} has a chain of parents longer than ${WIRE_MAX_DEPTH + 1}`);
		cur = row.parent_id;
	}
	let pieces: LayoutPiece[] = base?.pieces ?? [];
	for (let i = rows.length - 1; i >= 0; i--) {
		const row = rows[i]!;
		const middle = decodeLayout(decompressWire(row.codec, row.layout));
		const tail = row.keep_tail > 0 ? pieces.slice(pieces.length - row.keep_tail) : [];
		if (row.keep_head + row.keep_tail > pieces.length) throw new Error(`wire store: record ${row.id} keeps more pieces than its parent has`);
		pieces = [...pieces.slice(0, row.keep_head), ...middle, ...tail];
		if (pieces.length !== row.piece_count) throw new Error(`wire store: record ${row.id} composes to ${pieces.length} pieces, not ${row.piece_count}`);
	}
	const composed = { pieces, keys: pieces.map(pieceKey) };
	remember(db, id, composed);
	return composed;
}

/** Store the blocks of `pieces` the store lacks. Each is checked to decompress to its bytes before it is written. */
async function storeBlocks(db: AsyncDatabase, pieces: readonly WirePiece[]): Promise<void> {
	const seen = new Set<string>();
	for (const p of pieces) {
		if (p.kind !== "block") continue;
		const key = p.hash.toString("hex");
		if (seen.has(key)) continue;
		seen.add(key);
		if (await hasWireBlock(db, p.hash)) continue;
		const { codec, data } = compressWire(p.bytes);
		if (!decompressWire(codec, data).equals(p.bytes)) throw new Error(`wire store: block ${key} does not decompress to its bytes`);
		await insertWireBlock(db, { hash: p.hash, size: p.bytes.length, codec, data });
	}
}

/** Pick the record of the chain this one keeps the most bytes of. */
async function chooseParent(
	db: AsyncDatabase,
	chain: string,
	keys: readonly string[],
	sizes: readonly number[],
	maxDepth: number,
): Promise<{ id: string; depth: number; head: number; tail: number } | undefined> {
	let best: { id: string; depth: number; head: number; tail: number; saved: number } | undefined;
	for (const c of await recentChainRecords(db, chain, PARENT_CANDIDATES)) {
		if (c.depth >= maxDepth) continue;
		const composed = await composedLayout(db, c.id);
		if (!composed) continue;
		const { head, tail } = commonEnds(composed.keys, keys);
		let saved = 0;
		for (let i = 0; i < head; i++) saved += sizes[i]!;
		for (let i = sizes.length - tail; i < sizes.length; i++) saved += sizes[i]!;
		if (saved > 0 && (!best || saved > best.saved)) best = { id: c.id, depth: c.depth, head, tail, saved };
	}
	return best;
}

/**
 * Store one recorded body. A record whose id the store holds is not stored again,
 * so a source can hand the same record to every sync.
 *
 * The body's pieces must concatenate to the body, and the record's layout is read
 * back from the database and composed before the call returns. When either check
 * fails, the record is stored as one block of the whole body instead, so a fault in
 * the cut or in the graph never loses a body.
 */
export async function putWireRecord(db: AsyncDatabase, rec: WireRecordInsert, opts: PutWireOptions = {}): Promise<PutWireResult> {
	if (await hasWireRecord(db, rec.id)) return "exists";
	const bytes = Buffer.from(rec.bytes.buffer, rec.bytes.byteOffset, rec.bytes.byteLength);
	const digest = sha256(bytes);
	const meta = { id: rec.id, session_id: rec.session_id, source: rec.source, kind: rec.kind, chain: rec.chain, timestamp: rec.timestamp, size: bytes.length, sha256: digest };
	const pieces = splitWire(bytes, opts);

	if (cutIsExact(pieces, bytes)) {
		const keys = pieces.map(pieceKey);
		const sizes = pieces.map((p) => p.bytes.length);
		await storeBlocks(db, pieces);
		// A caller may ask for shorter chains, never for longer ones: the reader walks at most WIRE_MAX_DEPTH parents.
		const maxDepth = Math.max(1, Math.min(opts.maxDepth ?? WIRE_MAX_DEPTH, WIRE_MAX_DEPTH));
		const parent = await chooseParent(db, rec.chain, keys, sizes, maxDepth);
		const head = parent?.head ?? 0;
		const tail = parent?.tail ?? 0;
		const { codec, data } = compressWire(encodeLayout(pieces.slice(head, pieces.length - tail).map(layoutPiece)));
		await insertWireRecord(db, { ...meta, parent_id: parent?.id ?? null, keep_head: head, keep_tail: tail, piece_count: pieces.length, depth: parent ? parent.depth + 1 : 0, codec, layout: data });

		cacheFor(db).delete(rec.id);
		const composed = await composedLayout(db, rec.id);
		if (composed && composed.keys.length === keys.length && composed.keys.every((k, i) => k === keys[i])) return "stored";
		cacheFor(db).delete(rec.id);
		await deleteWireRecord(db, rec.id);
	}

	// The cut or the graph did not give the body back: keep the body whole instead.
	const whole: WirePiece[] = bytes.length === 0 ? [] : [{ kind: "block", hash: digest, bytes }];
	await storeBlocks(db, whole);
	const layout = compressWire(encodeLayout(whole.map(layoutPiece)));
	await insertWireRecord(db, { ...meta, parent_id: null, keep_head: 0, keep_tail: 0, piece_count: whole.length, depth: 0, codec: layout.codec, layout: layout.data });
	return "stored-whole";
}

/** The recorded bytes of one record, checked against its SHA-256, or undefined when the store does not hold it. */
export async function readWireRecord(db: AsyncDatabase, id: string): Promise<Buffer | undefined> {
	const row = await getWireRecordRow(db, id);
	if (!row) return undefined;
	const composed = await composedLayout(db, id);
	if (!composed) return undefined;
	const hashes = composed.pieces.flatMap((p) => ("hash" in p ? [p.hash] : []));
	const blocks = await getWireBlocks(db, hashes);
	const parts: Buffer[] = [];
	for (const p of composed.pieces) {
		if ("literal" in p) {
			parts.push(p.literal);
			continue;
		}
		const block = blocks.get(p.hash.toString("hex"));
		if (!block) throw new Error(`wire store: record ${id} needs block ${p.hash.toString("hex")}, which the store does not hold`);
		parts.push(decompressWire(block.codec, block.data));
	}
	const bytes = Buffer.concat(parts);
	if (bytes.length !== row.size || !sha256(bytes).equals(row.sha256)) throw new Error(`wire store: record ${id} does not rebuild to the bytes it recorded`);
	return bytes;
}
