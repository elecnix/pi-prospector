import { createHash } from "node:crypto";
import type { RecipeKey } from "./types.js";

/** JSON with object keys sorted at every depth and no whitespace, so equal values hash alike. */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj)
		.filter((k) => obj[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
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
