import { createHash } from "node:crypto";
import type { RecipeKey } from "./types.js";

/**
 * JSON with object keys sorted at every depth and no whitespace, so equal values
 * hash alike. Object properties whose value is undefined are omitted, as JSON
 * omits them. Any other value JSON cannot encode (undefined at the top level or
 * in an array, a function, a symbol, or a non-finite number) throws, because
 * JSON.stringify would return undefined or null and two different recipes could
 * hash alike.
 */
export function canonicalJson(value: unknown): string {
	if (value === null) return "null";
	if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`canonicalJson: unsupported number ${value}`);
		return JSON.stringify(value);
	}
	if (typeof value !== "object") throw new Error(`canonicalJson: unsupported value of type ${typeof value}`);
	if (Array.isArray(value)) {
		const parts: string[] = [];
		for (let i = 0; i < value.length; i++) {
			if (!(i in value)) unsupported("undefined");
			parts.push(canonicalJson(value[i]));
		}
		return `[${parts.join(",")}]`;
	}
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj)
		.filter((k) => obj[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function unsupported(kind: string): never {
	throw new Error(`canonicalJson: unsupported value of type ${kind}`);
}

export function sha256Hex(input: string | Uint8Array): string {
	return createHash("sha256").update(input).digest("hex");
}

export function textSha256(text: string): string {
	return sha256Hex(Buffer.from(text, "utf8"));
}

/** The experiment id: the hash of every input that changes the answer. */
export function recipeId(recipe: RecipeKey): string {
	return sha256Hex(canonicalJson(recipe));
}
