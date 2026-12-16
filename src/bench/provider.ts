import * as fs from "node:fs";
import { canonicalJson } from "./hash.js";
import type { ModelSettings, ProviderResponse } from "./types.js";

export interface ProviderCallRequest {
	settings: ModelSettings;
	system: string;
	user: string;
}

export interface ModelProvider {
	readonly name: string;
	complete(req: ProviderCallRequest): Promise<ProviderResponse>;
	/** Read the answer text out of a stored response body, so a dedupe hit needs no network call. */
	extractText(rawBody: string): string;
}

/** What the bench sends as the request body: one canonical JSON document, keys in fixed order. */
export function buildRequestBody(req: ProviderCallRequest): string {
	const body: Record<string, unknown> = { model: req.settings.model, max_tokens: req.settings.maxTokens };
	if (req.settings.effort !== undefined) body["effort"] = req.settings.effort;
	if (req.settings.temperature !== undefined) body["temperature"] = req.settings.temperature;
	if (req.settings.seed !== undefined) body["seed"] = req.settings.seed;
	if (req.settings.routing !== undefined) body["routing"] = req.settings.routing;
	body["system"] = req.system;
	body["user"] = req.user;
	return canonicalJson(body);
}

export interface RecordedEntry {
	match?: { model?: string; userIncludes?: string };
	status?: "ok" | "empty" | "error";
	httpStatus?: number | null;
	error?: string | null;
	finishReason?: string | null;
	text?: string;
	usage?: unknown;
	/** Exact response body to store; built from text and usage when absent. */
	rawBody?: string;
}

/**
 * A provider that answers from a recorded fixture. Tests and offline dry runs use
 * it; it makes no network call.
 */
export class RecordedProvider implements ModelProvider {
	readonly name = "recorded";
	/** Number of times the bench asked this provider for a new answer. */
	calls = 0;
	private readonly used = new Set<number>();
	constructor(private readonly entries: RecordedEntry[]) {}

	async complete(req: ProviderCallRequest): Promise<ProviderResponse> {
		this.calls++;
		const index = this.entries.findIndex((e, i) => {
			if (this.used.has(i)) return false;
			const m = e.match;
			if (!m) return true;
			if (m.model !== undefined && m.model !== req.settings.model) return false;
			if (m.userIncludes !== undefined && !req.user.includes(m.userIncludes)) return false;
			return true;
		});
		const requestBody = buildRequestBody(req);
		if (index < 0) {
			return { status: "error", httpStatus: null, error: "recorded provider: no matching entry left", finishReason: null, text: "", rawBody: "", requestBody, usage: null };
		}
		this.used.add(index);
		const e = this.entries[index]!;
		const status = e.status ?? (e.text && e.text.trim() ? "ok" : "empty");
		const text = e.text ?? "";
		const rawBody = e.rawBody ?? JSON.stringify({ text, usage: e.usage ?? null, finish_reason: e.finishReason ?? null });
		return {
			status,
			httpStatus: e.httpStatus ?? (status === "error" ? 500 : 200),
			error: e.error ?? (status === "error" ? "recorded error" : null),
			finishReason: e.finishReason ?? null,
			text,
			rawBody,
			requestBody,
			usage: e.usage ?? null,
		};
	}

	extractText(rawBody: string): string {
		return extractTextFromBody(rawBody);
	}
}

/** Read the answer out of a stored response body: the bench's own shape, or OpenAI chat completions. */
export function extractTextFromBody(rawBody: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		throw new Error("provider body is not JSON, so its answer cannot be read back");
	}
	const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
	if (typeof obj["text"] === "string") return obj["text"];
	const choices = obj["choices"];
	if (Array.isArray(choices) && choices.length > 0) {
		const first = choices[0];
		const message = first !== null && typeof first === "object" ? (first as Record<string, unknown>)["message"] : undefined;
		const content = message !== null && typeof message === "object" ? (message as Record<string, unknown>)["content"] : undefined;
		if (typeof content === "string") return content;
	}
	if (Array.isArray(obj["content"])) {
		const parts: string[] = [];
		for (const block of obj["content"]) {
			if (block === null || typeof block !== "object") continue;
			const b = block as Record<string, unknown>;
			if (b["type"] === "text" && typeof b["text"] === "string") parts.push(b["text"]);
		}
		return parts.join("");
	}
	return "";
}

/** Read the response list from fixture JSON: an array, or an object with a `responses` array. */
export function parseRecordedFixture(text: string, label: string): RecordedEntry[] {
	const parsed: unknown = JSON.parse(text);
	const entries = Array.isArray(parsed) ? parsed : parsed !== null && typeof parsed === "object" ? (parsed as { responses?: unknown }).responses : undefined;
	if (!Array.isArray(entries)) throw new Error(`recorded provider fixture ${label} must hold an array of responses`);
	for (let i = 0; i < entries.length; i++) {
		const e: unknown = entries[i];
		if (e === null || typeof e !== "object" || Array.isArray(e)) throw new Error(`recorded provider fixture ${label} entry ${i} must be an object`);
	}
	return entries as RecordedEntry[];
}

export function recordedProviderFromFile(path: string): RecordedProvider {
	return new RecordedProvider(parseRecordedFixture(fs.readFileSync(path, "utf8"), path));
}

/** Build a provider from `recorded:<path>`; other names need the provider the operator will configure. */
export function providerFromSpec(spec: string): ModelProvider {
	if (spec.startsWith("recorded:")) return recordedProviderFromFile(spec.slice("recorded:".length));
	throw new Error(`no provider named '${spec}'. Use recorded:<fixture.json> until the operator names the paid provider and its key.`);
}
