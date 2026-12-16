/**
 * Wire pieces: how one recorded body (a request a client sent, a response it got)
 * is cut into pieces that the wire store keeps once each.
 *
 * A coding agent sends a model the whole conversation on every turn, so the
 * request of turn N is the request of turn N-1 plus a few new messages. Cut at
 * JSON member boundaries, consecutive requests share almost all of their pieces,
 * and the store keeps each piece once (see `wire-store.ts`).
 *
 * The cut is byte-exact: the pieces partition the input, so concatenating them
 * gives back the very bytes that were recorded, whitespace, escapes and key order
 * included. Nothing is parsed into values and serialized again. Input that is not
 * one JSON value (a stream of events, a truncated body, plain text) is one piece.
 *
 * Pure: no I/O, no database.
 */
import { createHash } from "node:crypto";

/**
 * A JSON object or array larger than this many bytes is cut at its members.
 *
 * Measured on an hour of real coding-agent traffic (4,308 bodies, 1.2 GB): cut
 * sizes from 512 bytes to 16 KiB stored within 2% of each other, because the bytes
 * that remain are each turn's new text. 4 KiB with 1 KiB blocks stored the least
 * with about half the blocks, and a block row costs a key and an index entry.
 */
export const WIRE_SPLIT_BYTES = 4096;

/** A piece this many bytes or larger is a block: stored once, by its SHA-256. Smaller ones are kept inline. */
export const WIRE_BLOCK_BYTES = 1024;

/** Containers nested deeper than this are not cut further, so hostile nesting cannot exhaust the stack. */
const MAX_NESTING = 64;

/** One piece of a body: a block the store keeps once, or a literal kept inline in the record. */
export type WirePiece = { kind: "block"; hash: Buffer; bytes: Buffer } | { kind: "literal"; bytes: Buffer };

/** A piece as a record's layout names it: a block by hash, or the literal bytes themselves. */
export type LayoutPiece = { hash: Buffer } | { literal: Buffer };

export interface SplitOptions {
	splitBytes?: number;
	blockBytes?: number;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const COMMA = 0x2c;
const COLON = 0x3a;

function isWhitespace(c: number | undefined): boolean {
	return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

function skipWhitespace(b: Buffer, i: number): number {
	while (i < b.length && isWhitespace(b[i])) i++;
	return i;
}

/** End of the string that opens at `i` (one past its closing quote), or -1 when it never closes. */
function scanString(b: Buffer, i: number): number {
	let j = i + 1;
	while (j < b.length) {
		const c = b[j];
		if (c === BACKSLASH) j += 2;
		else if (c === QUOTE) return j + 1;
		else j++;
	}
	return -1;
}

/**
 * End of the JSON value that starts at `i`, or -1 when it does not end.
 *
 * Containers are skipped by bracket depth outside strings. The scan finds spans;
 * it does not check the grammar inside them, and it need not: the cut is exact
 * whatever the bytes are, and a container the descent cannot read is kept whole.
 */
function scanValue(b: Buffer, i: number): number {
	const c = b[i];
	if (c === QUOTE) return scanString(b, i);
	if (c === OPEN_OBJECT || c === OPEN_ARRAY) {
		let depth = 0;
		let j = i;
		while (j < b.length) {
			const d = b[j];
			if (d === QUOTE) {
				j = scanString(b, j);
				if (j < 0) return -1;
				continue;
			}
			if (d === OPEN_OBJECT || d === OPEN_ARRAY) depth++;
			else if (d === CLOSE_OBJECT || d === CLOSE_ARRAY) {
				depth--;
				if (depth === 0) return j + 1;
			}
			j++;
		}
		return -1;
	}
	let j = i;
	while (j < b.length) {
		const d = b[j];
		if (isWhitespace(d) || d === COMMA || d === CLOSE_OBJECT || d === CLOSE_ARRAY || d === COLON) break;
		j++;
	}
	return j > i ? j : -1;
}

function sha256(bytes: Buffer): Buffer {
	return createHash("sha256").update(bytes).digest();
}

class Cutter {
	readonly pieces: WirePiece[] = [];
	/** Whether the last piece is glue (brackets, keys, separators), which the next glue extends. */
	private lastIsGlue = false;

	constructor(
		private readonly b: Buffer,
		private readonly splitBytes: number,
		private readonly blockBytes: number,
	) {}

	glue(from: number, to: number): void {
		if (to <= from) return;
		const last = this.pieces[this.pieces.length - 1];
		if (this.lastIsGlue && last) {
			// Glue spans are adjacent by construction, so the merged piece is one view of the input.
			const start = last.bytes.byteOffset - this.b.byteOffset;
			this.pieces[this.pieces.length - 1] = { kind: "literal", bytes: this.b.subarray(start, to) };
			return;
		}
		this.pieces.push({ kind: "literal", bytes: this.b.subarray(from, to) });
		this.lastIsGlue = true;
	}

	leaf(from: number, to: number, asGlue = false): void {
		const bytes = this.b.subarray(from, to);
		// A small scalar member of an object belongs with its key: it changes with the object around it.
		if (asGlue && bytes.length < this.blockBytes) {
			this.glue(from, to);
			return;
		}
		this.pieces.push(bytes.length >= this.blockBytes ? { kind: "block", hash: sha256(bytes), bytes } : { kind: "literal", bytes });
		this.lastIsGlue = false;
	}

	/** Cut the value spanning [s, e): a leaf, or a container cut at its members. */
	value(s: number, e: number, nesting: number, inObject = false): void {
		const open = this.b[s];
		const isContainer = open === OPEN_OBJECT || open === OPEN_ARRAY;
		if (!isContainer) {
			this.leaf(s, e, inObject);
			return;
		}
		if (e - s <= this.splitBytes || nesting >= MAX_NESTING) {
			this.leaf(s, e);
			return;
		}
		// The container's opening glue may extend the last piece rather than push one,
		// so the rollback restores that piece as well as the count.
		const mark = this.pieces.length;
		const markLast = this.pieces[mark - 1];
		const markGlue = this.lastIsGlue;
		if (!this.members(s, e, open === OPEN_OBJECT, nesting)) {
			// The container did not read as JSON: keep it whole rather than guess.
			this.pieces.length = mark;
			if (markLast) this.pieces[mark - 1] = markLast;
			this.lastIsGlue = markGlue;
			this.leaf(s, e);
		}
	}

	private members(s: number, e: number, isObject: boolean, nesting: number): boolean {
		const b = this.b;
		const close = isObject ? CLOSE_OBJECT : CLOSE_ARRAY;
		let glueFrom = s;
		let p = skipWhitespace(b, s + 1);
		if (b[p] === close) {
			if (p + 1 !== e) return false;
			this.glue(s, e);
			return true;
		}
		for (;;) {
			if (isObject) {
				if (b[p] !== QUOTE) return false;
				const keyEnd = scanString(b, p);
				if (keyEnd < 0) return false;
				p = skipWhitespace(b, keyEnd);
				if (b[p] !== COLON) return false;
				p = skipWhitespace(b, p + 1);
			}
			const valueEnd = scanValue(b, p);
			if (valueEnd < 0 || valueEnd > e) return false;
			this.glue(glueFrom, p);
			this.value(p, valueEnd, nesting + 1, isObject);
			glueFrom = valueEnd;
			p = skipWhitespace(b, valueEnd);
			if (b[p] === COMMA) {
				p = skipWhitespace(b, p + 1);
				continue;
			}
			if (b[p] === close && p + 1 === e) {
				this.glue(glueFrom, e);
				return true;
			}
			return false;
		}
	}
}

/**
 * Cut a recorded body into pieces whose concatenation is the body.
 *
 * One JSON value, with optional whitespace around it, is cut at the members of
 * every object or array larger than `splitBytes`; a member at or below that size
 * is one piece. Anything else is one piece.
 */
export function splitWire(input: Uint8Array, opts: SplitOptions = {}): WirePiece[] {
	const b = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
	const cutter = new Cutter(b, opts.splitBytes ?? WIRE_SPLIT_BYTES, opts.blockBytes ?? WIRE_BLOCK_BYTES);
	if (b.length === 0) return [];
	const start = skipWhitespace(b, 0);
	const end = start < b.length ? scanValue(b, start) : -1;
	if (end < 0 || skipWhitespace(b, end) !== b.length) {
		cutter.leaf(0, b.length);
		return cutter.pieces;
	}
	cutter.glue(0, start);
	cutter.value(start, end, 0);
	cutter.glue(end, b.length);
	return cutter.pieces;
}

/** A string that is equal for two pieces exactly when they hold the same bytes. */
export function pieceKey(p: WirePiece | LayoutPiece): string {
	if ("hash" in p) return "b" + p.hash.toString("latin1");
	if ("literal" in p) return "l" + p.literal.toString("latin1");
	return "l" + p.bytes.toString("latin1");
}

/** The piece as a layout names it. */
export function layoutPiece(p: WirePiece): LayoutPiece {
	return p.kind === "block" ? { hash: p.hash } : { literal: p.bytes };
}

/**
 * How many pieces two layouts share at their start (`head`) and at their end
 * (`tail`). The two never overlap: `head + tail` is at most the shorter length.
 */
export function commonEnds(a: readonly string[], b: readonly string[]): { head: number; tail: number } {
	const max = Math.min(a.length, b.length);
	let head = 0;
	while (head < max && a[head] === b[head]) head++;
	let tail = 0;
	while (head + tail < max && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
	return { head, tail };
}

const TAG_BLOCK = 0x01;
const TAG_LITERAL = 0x02;

function varint(n: number): Buffer {
	const out: number[] = [];
	let v = n;
	while (v >= 0x80) {
		out.push((v & 0x7f) | 0x80);
		v = Math.floor(v / 128);
	}
	out.push(v);
	return Buffer.from(out);
}

/** Encode a layout: each block as its tag and 32-byte hash, each literal as its tag, length and bytes. */
export function encodeLayout(pieces: readonly LayoutPiece[]): Buffer {
	const parts: Buffer[] = [];
	for (const p of pieces) {
		if ("hash" in p) {
			if (p.hash.length !== 32) throw new Error(`a block hash is 32 bytes, got ${p.hash.length}`);
			parts.push(Buffer.of(TAG_BLOCK), p.hash);
		} else {
			parts.push(Buffer.of(TAG_LITERAL), varint(p.literal.length), p.literal);
		}
	}
	return Buffer.concat(parts);
}

/** Decode what {@link encodeLayout} wrote. A truncated or unknown entry is an error, never a short layout. */
export function decodeLayout(buf: Buffer): LayoutPiece[] {
	const out: LayoutPiece[] = [];
	let i = 0;
	while (i < buf.length) {
		const tag = buf[i++];
		if (tag === TAG_BLOCK) {
			if (i + 32 > buf.length) throw new Error("wire layout: truncated block hash");
			out.push({ hash: buf.subarray(i, i + 32) });
			i += 32;
		} else if (tag === TAG_LITERAL) {
			let len = 0;
			let scale = 1;
			for (let n = 0; ; n++) {
				// Seven bytes carry 49 bits, more than any buffer holds; a longer length is corrupt.
				if (n === 7) throw new Error("wire layout: literal length too long");
				const c = buf[i++];
				if (c === undefined) throw new Error("wire layout: truncated literal length");
				len += (c & 0x7f) * scale;
				if (c < 0x80) break;
				scale *= 128;
			}
			if (i + len > buf.length) throw new Error("wire layout: truncated literal");
			out.push({ literal: buf.subarray(i, i + len) });
			i += len;
		} else {
			throw new Error(`wire layout: unknown entry tag ${String(tag)}`);
		}
	}
	return out;
}
