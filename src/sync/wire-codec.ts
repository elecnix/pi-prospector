/**
 * Compression for the wire store's blocks and layouts.
 *
 * zstd where the running Node has it (22.15 and later), Brotli otherwise. The
 * codec is stored beside every compressed value, so a store written by one Node
 * reads on another, and bytes that compression would grow are stored as they are.
 */
import * as zlib from "node:zlib";

export type WireCodec = "zstd" | "br" | "none";

type ZstdZlib = typeof zlib & {
	zstdCompressSync?: (buf: Uint8Array) => Buffer;
	zstdDecompressSync?: (buf: Uint8Array) => Buffer;
};

const z = zlib as ZstdZlib;

/** The codec this process writes. */
export const WRITE_CODEC: Exclude<WireCodec, "none"> = typeof z.zstdCompressSync === "function" ? "zstd" : "br";

export function compressWire(bytes: Buffer): { codec: WireCodec; data: Buffer } {
	if (bytes.length === 0) return { codec: "none", data: bytes };
	const data =
		WRITE_CODEC === "zstd"
			? z.zstdCompressSync!(bytes)
			: zlib.brotliCompressSync(bytes, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } });
	return data.length < bytes.length ? { codec: WRITE_CODEC, data } : { codec: "none", data: bytes };
}

export function decompressWire(codec: string, data: Buffer): Buffer {
	switch (codec) {
		case "none":
			return data;
		case "br":
			return zlib.brotliDecompressSync(data);
		case "zstd":
			if (typeof z.zstdDecompressSync !== "function") throw new Error("wire store: this Node has no zstd; read the store with Node 22.15 or later");
			return z.zstdDecompressSync(data);
		default:
			throw new Error(`wire store: unknown codec '${codec}'`);
	}
}
