/**
 * The prose a Python script holds in its string literals.
 *
 * Agents often write a ticket payload or rewrite a pull request body with a
 * Python heredoc (`python3 - "$payload" <<'PY'`) instead of a shell heredoc,
 * so the text sits in Python string literals. Three shapes cover what agents
 * write:
 *
 *   - **a payload**: a dict whose keys name fields (`"title": …`,
 *     `"description": desc`) and a `json.dump` that writes it. The fields come
 *     out as one JSON object, so the command that later sends the payload reads
 *     it with the same tool table as any other;
 *   - **replacements**: `s.replace(old, new)`, a helper such as
 *     `rep(old, new)`, or a list of `(old, new)` pairs. Each new passage is an
 *     edit of the file the script rewrites, with the passage it replaced;
 *   - **a body**: a triple-quoted literal that reads as prose, written to a
 *     file the script names.
 *
 * The file a script writes is the first argument after `-` on its command
 * line, or a path literal in the script. A script whose target cannot be told
 * yields nothing rather than a guess.
 */

import { Type, type Static } from "typebox";

export const PythonLiteral = Type.Object({
	value: Type.String(),
	triple: Type.Boolean(),
});
export type PythonLiteral = Static<typeof PythonLiteral>;

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', "\n": "" };

/**
 * The script with each string literal replaced by `__S<n>__`, and the
 * literals in order. Comments are dropped.
 */
export function pythonLiterals(src: string): { code: string; literals: PythonLiteral[] } {
	const literals: PythonLiteral[] = [];
	let code = "";
	for (let i = 0; i < src.length; i++) {
		const ch = src[i]!;
		if (ch === "#") {
			const nl = src.indexOf("\n", i);
			i = (nl < 0 ? src.length : nl) - 1;
			continue;
		}
		let q = i;
		let prefix = "";
		while (/[rRbBuUfF]/.test(src[q] ?? "") && q - i < 2) {
			prefix += src[q];
			q++;
		}
		const quote = src[q];
		const startsWord = i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]!);
		if ((quote !== '"' && quote !== "'") || (prefix !== "" && !startsWord)) {
			code += ch;
			continue;
		}
		const raw = /r/i.test(prefix);
		const triple = src.startsWith(quote.repeat(3), q);
		const close = triple ? quote.repeat(3) : quote;
		let j = q + close.length;
		let value = "";
		for (; j < src.length; j++) {
			if (src.startsWith(close, j)) break;
			const c = src[j]!;
			if (!triple && c === "\n") break;
			if (c === "\\" && j + 1 < src.length) {
				const next = src[j + 1]!;
				value += raw ? `\\${next}` : (ESCAPES[next] ?? `\\${next}`);
				j++;
				continue;
			}
			value += c;
		}
		code += `__S${literals.length}__`;
		literals.push({ value, triple });
		i = Math.min(src.length, j + close.length) - 1;
	}
	return { code, literals };
}

export const PythonReading = Type.Object({
	/** Field values of a payload the script dumps as JSON, keyed by field name. */
	payload: Type.Union([Type.Record(Type.String(), Type.String()), Type.Null()]),
	/** New passages with the passages they replace, and where each sits in the script. */
	replacements: Type.Array(Type.Object({ text: Type.String(), replaces: Type.String(), at: Type.Number() })),
	/** Triple-quoted literals that are neither a payload field nor a replacement. */
	bodies: Type.Array(Type.Object({ text: Type.String(), at: Type.Number() })),
	/** Path literals the script names, in order, and where each sits. */
	paths: Type.Array(Type.Object({ path: Type.String(), at: Type.Number() })),
});
export type PythonReading = Static<typeof PythonReading>;

/** Field names a payload carries prose in. */
const PAYLOAD_FIELDS = new Set(["title", "description", "body", "text", "comment", "message", "notes", "content", "recommendation", "summary"]);

/** Read a Python script for the prose its literals carry. */
export function readPythonScript(src: string): PythonReading {
	const { code, literals } = pythonLiterals(src);
	const lit = (n: string): PythonLiteral => literals[Number(n)]!;
	const used = new Set<number>();

	// `name = "…"`: a variable holding a literal, which a dict may name later.
	const vars = new Map<string, number>();
	for (const m of code.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\(\s*)?__S(\d+)__/g)) vars.set(m[1]!, Number(m[2]));

	let payload: Record<string, string> | null = null;
	if (/\bjson\.dumps?\s*\(/.test(code)) {
		const fields: Record<string, string> = {};
		const take = (name: string, ref: string): void => {
			if (!PAYLOAD_FIELDS.has(name)) return;
			const index = /^__S(\d+)__$/.exec(ref)?.[1];
			const n = index !== undefined ? Number(index) : vars.get(ref);
			if (n === undefined) return;
			fields[name] = literals[n]!.value;
			used.add(n);
		};
		// `"title": …` in a dict literal, and `title=…` in `dict(…)`.
		for (const m of code.matchAll(/__S(\d+)__\s*:\s*(__S\d+__|[A-Za-z_][A-Za-z0-9_]*)/g)) take(lit(m[1]!).value, m[2]!);
		for (const m of code.matchAll(/[(,]\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(__S\d+__|[A-Za-z_][A-Za-z0-9_]*)/g)) take(m[1]!, m[2]!);
		if (Object.keys(fields).length > 0) payload = fields;
	}

	const replacements: Array<{ text: string; replaces: string; at: number }> = [];
	const pair = (a: string, b: string, at: number): void => {
		const old = Number(a);
		const now = Number(b);
		if (used.has(now)) return;
		used.add(old);
		used.add(now);
		replacements.push({ text: literals[now]!.value, replaces: literals[old]!.value, at });
	};
	for (const m of code.matchAll(/\b(?:replace|rep|sub|swap|edit|patch)\s*\(\s*__S(\d+)__\s*,\s*__S(\d+)__\s*[,)]/g)) pair(m[1]!, m[2]!, m.index);
	if (/\.replace\s*\(/.test(code)) {
		for (const m of code.matchAll(/\(\s*__S(\d+)__\s*,\s*__S(\d+)__\s*\)/g)) pair(m[1]!, m[2]!, m.index);
	}

	const at = new Map<number, number>();
	for (const m of code.matchAll(/__S(\d+)__/g)) at.set(Number(m[1]), m.index);
	const paths: Array<{ path: string; at: number }> = [];
	literals.forEach((l, n) => {
		if (/^(?:[~/.$]|[A-Za-z0-9_-]+\/)[^\s'"]*\.[A-Za-z0-9]{1,8}$/.test(l.value) || /^[A-Za-z0-9_.-]+\.(?:md|markdown|mdx|txt|rst|adoc|html?|json)$/i.test(l.value)) {
			paths.push({ path: l.value, at: at.get(n) ?? 0 });
		}
	});

	const bodies: Array<{ text: string; at: number }> = [];
	literals.forEach((l, n) => {
		if (l.triple && !used.has(n)) bodies.push({ text: l.value, at: at.get(n) ?? 0 });
	});
	return { payload, replacements, bodies, paths };
}
