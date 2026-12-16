import { putWireRecord, readWireRecord } from "../sync/wire-store.js";
import type { AsyncDatabase } from "../db/async-db.js";

export const WITHHELD_HEADERS = new Set(["authorization", "proxy-authorization", "x-api-key", "x-goog-api-key", "api-key", "x-amz-security-token", "cookie", "set-cookie"]);

/** Whether a header name carries a credential: the explicit list, or any name with authorization, api key, token, secret or cookie in it. */
export function isCredentialHeader(name: string): boolean {
	const lower = name.toLowerCase();
	return WITHHELD_HEADERS.has(lower) || /(authorization|api[-_]?key|token|secret|cookie|credential)/.test(lower);
}

/**
 * Replace credential headers with `[withheld]` before any header map is logged.
 * Wire bodies come from `buildRequestBody`, which encodes model, settings,
 * prompt and text only, so no request or response body carries a credential.
 */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers)) out[k] = isCredentialHeader(k) ? "[withheld]" : v;
	return out;
}

export interface WireExchange {
	experimentId: string;
	callId: string;
	chain: string;
	timestamp: string;
	requestBytes: Uint8Array;
	responseBytes: Uint8Array;
}

export interface WireRef {
	requestCallId: string;
	responseCallId: string;
}

export function wireIds(callId: string): WireRef {
	return { requestCallId: `${callId}:request`, responseCallId: `${callId}:response` };
}

/** Store the exact request and response bytes of one attempt, each as its own record of the chain. Bodies hold no headers and no credential. */
export async function recordExchange(db: AsyncDatabase, exchange: WireExchange): Promise<WireRef> {
	const ids = wireIds(exchange.callId);
	const base = { session_id: exchange.experimentId, source: "bench", chain: exchange.chain, timestamp: exchange.timestamp };
	await putWireRecord(db, { ...base, id: ids.requestCallId, kind: "request", bytes: exchange.requestBytes });
	await putWireRecord(db, { ...base, id: ids.responseCallId, kind: "response", bytes: exchange.responseBytes });
	return ids;
}

/** The stored response body of one record, or undefined when the store lacks it. */
export async function readStoredBody(db: AsyncDatabase, callId: string): Promise<string | undefined> {
	const body = await readWireRecord(db, callId);
	return body?.toString("utf8");
}
