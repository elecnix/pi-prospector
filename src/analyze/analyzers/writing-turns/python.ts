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
			// A name of the script's own that starts like a placeholder gets one more `_`,
			// so `__S5__` reads as `__S_5__` and never as literal 5.
			if (ch === "S" && code.endsWith("__S")) code += "_";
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
	/** Whether the script reads a file, so a literal it writes changes that file rather than replacing it. */
	readsFile: Type.Boolean(),
});
export type PythonReading = Static<typeof PythonReading>;

/** Field names a payload carries prose in. */
const PAYLOAD_FIELDS = new Set(["title", "description", "body", "text", "comment", "message", "notes", "content", "recommendation", "summary"]);

/** Read a Python script for the prose its literals carry. */
/**
 * The top-level arguments of a call whose `(` ends just before `from`, each
 * trimmed, and the index just past its `)`. Strings are placeholders by now,
 * so a comma or a bracket inside one does not count. Null when the call never
 * closes.
 */
function callArguments(code: string, from: number): { list: string[]; end: number } | null {
	const list: string[] = [];
	let depth = 0;
	let start = from;
	for (let i = from; i < code.length; i++) {
		const ch = code[i]!;
		if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if (depth > 0 && (ch === ")" || ch === "]" || ch === "}")) depth--;
		else if (ch === "," && depth === 0) {
			list.push(code.slice(start, i).trim());
			start = i + 1;
		} else if (ch === ")") {
			const last = code.slice(start, i).trim();
			if (last !== "" || list.length > 0) list.push(last);
			return { list, end: i + 1 };
		}
	}
	return null;
}

export function readPythonScript(src: string): PythonReading {
	const { code, literals } = pythonLiterals(src);
	const lit = (n: string): PythonLiteral => literals[Number(n)]!;
	const used = new Set<number>();

	// `name = "…"`: a variable holding a literal, which a dict or a call may
	// name later. A name can be bound again, so a use reads the binding before it.
	const bindings: Array<{ name: string; n: number; at: number }> = [];
	// Only an assignment binds: `f(body="…")` and `def f(body="…")` sit inside brackets.
	for (const m of code.matchAll(/(?<![\w.])([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]+)?=(?!=)\s*(?:\(\s*)?__S(\d+)__/g)) {
		if (depthAt(code, m.index) === 0) bindings.push({ name: m[1]!, n: Number(m[2]), at: m.index });
	}
	/** The literal a placeholder or a variable stands for at a point of the script. */
	const literalAt = (ref: string, at: number): number | undefined => {
		const index = /^__S(\d+)__$/.exec(ref)?.[1];
		if (index !== undefined) return Number(index);
		return bindings.filter((b) => b.name === ref && b.at < at).pop()?.n;
	};
	const REF = "(__S\\d+__|[A-Za-z_][A-Za-z0-9_]*)";

	// The payload is the object the script writes as JSON: the last
	// `json.dump` to a file or `.write(json.dumps(…))`, or the last
	// `json.dumps` when the script writes none, so a debug print of another
	// dict is not read. Its fields are those of a dict literal, a `dict(…)`
	// call, or the dict bound to the dumped variable, with the items set on it
	// by key before the dump. As in Python, a later assignment wins.
	const fields: Record<string, string> = {};
	const assigned: Array<{ name: string; ref: string; at: number }> = [];
	// Only the object's own fields: a key inside a nested dict or list is not one.
	const readObject = (span: string, offset: number): void => {
		for (const m of span.matchAll(new RegExp(`__S(\\d+)__\\s*:\\s*${REF}`, "g"))) {
			if (depthAt(span, m.index) === 1) assigned.push({ name: lit(m[1]!).value, ref: m[2]!, at: offset + m.index });
		}
		if (/^dict\s*\(/.test(span)) {
			for (const m of span.matchAll(new RegExp(`[(,]\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*${REF}`, "g"))) {
				if (depthAt(span, m.index + 1) === 1) assigned.push({ name: m[1]!, ref: m[2]!, at: offset + m.index });
			}
		}
	};
	const dumps = [...code.matchAll(/\bjson\.(dumps?)\s*\(\s*/g)].map((m) => ({
		index: m.index,
		start: m.index + m[0].length,
		toFile: m[1] === "dump" || /\.write\s*\(\s*$/.test(code.slice(0, m.index)),
	}));
	const dump = dumps.filter((d) => d.toFile).pop() ?? dumps.pop();
	if (dump) {
		const literal = objectAt(code, dump.start);
		const name = literal === null ? /^[A-Za-z_][A-Za-z0-9_]*/.exec(code.slice(dump.start))?.[0] : undefined;
		if (literal !== null) readObject(literal, dump.start);
		else if (name !== undefined) {
			const before = code.slice(0, dump.index);
			const bound = [...before.matchAll(new RegExp(`\\b${name}\\s*=\\s*(?=\\{|dict\\s*\\()`, "g"))].pop();
			const from = bound ? bound.index + bound[0].length : 0;
			const object = bound ? objectAt(code, from) : null;
			if (object !== null) readObject(object, from);
			for (const m of before.matchAll(new RegExp(`\\b${name}\\s*\\[\\s*__S(\\d+)__\\s*\\]\\s*=\\s*${REF}`, "g"))) {
				if (m.index >= from) assigned.push({ name: lit(m[1]!).value, ref: m[2]!, at: m.index });
			}
		}
		for (const a of assigned.sort((x, y) => x.at - y.at)) {
			if (!PAYLOAD_FIELDS.has(a.name)) continue;
			const n = literalAt(a.ref, a.at);
			if (n === undefined) continue;
			fields[a.name] = literals[n]!.value;
			used.add(n);
		}
	}
	const payload = Object.keys(fields).length > 0 ? fields : null;

	const replacements: Array<{ text: string; replaces: string; at: number }> = [];
	// A helper's parameters stand for its arguments, never for the bindings
	// outside it, so an edit made through them is read at the call instead.
	// Each helper maps to its parameters and the two that its `.replace` takes.
	const helpers = new Map<string, { params: string[]; old: string; now: string }>();
	const defs: Array<{ start: number; end: number; params: string[] }> = [];
	const shadowed = (ref: string, at: number): boolean => !/^__S\d+__$/.test(ref) && defs.some((d) => at >= d.start && at < d.end && d.params.includes(ref));
	// Two patterns can match one call; the end of its arguments names the call.
	const paired = new Set<number>();
	const pair = (a: string, b: string, at: number, end: number): void => {
		const old = literalAt(a, at);
		const now = literalAt(b, at);
		if (old === undefined || now === undefined || paired.has(end) || shadowed(a, at) || shadowed(b, at)) return;
		paired.add(end);
		used.add(old);
		used.add(now);
		replacements.push({ text: literals[now]!.value, replaces: literals[old]!.value, at });
	};
	// A replacement edits the text of a file the script read: a variable bound
	// to `.read()` or `.read_text()`, or to a `.replace` on one, or a `.replace`
	// chained on the read itself. A helper the script defines around `.replace`
	// counts too. `re.sub` takes a pattern rather than a passage, and a
	// `.replace` on any other string is not an edit of the file.
	const fileText = new Set<string>();
	// The name opens a statement, so `p = argv[1]; s = open(p).read()` binds `s`.
	for (const m of code.matchAll(/(?:^|;)[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*=(?!=)[^\n;]*\.read(?:_text)?\s*\([^()\n]*\)/gm)) fileText.add(m[1]!);
	for (let grew = true; grew; ) {
		grew = false;
		for (const m of code.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([A-Za-z_][A-Za-z0-9_]*)\s*\.replace\s*\(/g)) {
			if (fileText.has(m[2]!) && !fileText.has(m[1]!)) {
				fileText.add(m[1]!);
				grew = true;
			}
		}
	}
	for (const m of code.matchAll(/^([ \t]*)def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/gm)) {
		const rest = code.slice(m.index + m[0].length);
		const end = rest.search(new RegExp(`\\n[ \\t]{0,${m[1]!.length}}(?=\\S)`));
		const params = m[3]!
			.split(",")
			.map((p) => p.split(/[=:]/)[0]!.trim().replace(/^\*+/, ""))
			.filter(Boolean);
		defs.push({ start: m.index, end: m.index + m[0].length + (end < 0 ? rest.length : end), params });
		for (const r of (end < 0 ? rest : rest.slice(0, end)).matchAll(/\.replace\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*[,)]/g)) {
			if (params.includes(r[1]!) && params.includes(r[2]!)) {
				helpers.set(m[2]!, { params, old: r[1]!, now: r[2]! });
				break;
			}
		}
	}
	// Each call of a chain, `.replace(a, b).replace(c, d)`, edits the same text.
	const call = new RegExp(`\\s*\\.replace\\s*\\(\\s*${REF}\\s*,\\s*${REF}\\s*(?:,[^()]*)?\\)`, "y");
	for (const m of code.matchAll(new RegExp(`(?:\\b([A-Za-z_][A-Za-z0-9_]*)|(\\.read(?:_text)?\\s*\\([^()\\n]*\\)))(?=\\s*\\.replace\\s*\\()`, "g"))) {
		if (m[2] === undefined && !fileText.has(m[1]!)) continue;
		call.lastIndex = m.index + m[0].length;
		for (let c = call.exec(code); c !== null; c = call.exec(code)) pair(c[1]!, c[2]!, c.index, c.index + c[0].length);
	}
	// A call passes the helper's values by position or by keyword.
	for (const m of code.matchAll(/(?<![.\w])(?<!\bdef\s+)([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
		const helper = helpers.get(m[1]!);
		if (helper === undefined) continue;
		const args = callArguments(code, m.index + m[0].length);
		if (args === null) continue;
		const bound = new Map<string, string>();
		args.list.forEach((arg, n) => {
			const kw = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*([\s\S]*)$/.exec(arg);
			if (kw) bound.set(kw[1]!, kw[2]!.trim());
			else if (helper.params[n] !== undefined) bound.set(helper.params[n]!, arg);
		});
		const old = bound.get(helper.old);
		const now = bound.get(helper.now);
		const ref = new RegExp(`^${REF}$`);
		if (old !== undefined && now !== undefined && ref.test(old) && ref.test(now)) pair(old, now, m.index, args.end);
	}
	// A list of `(old, new)` pairs fed to such a `.replace`: a pair is a tuple
	// that opens a list or follows another item, never the arguments of a call
	// such as `open(path, "w")`.
	const editsFileText = helpers.size > 0 || [...code.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\.replace\s*\(/g)].some((m) => fileText.has(m[1]!));
	if (editsFileText) {
		for (const m of code.matchAll(/[[(,]\s*\(\s*__S(\d+)__\s*,\s*__S(\d+)__\s*\)/g)) pair(`__S${m[1]}__`, `__S${m[2]}__`, m.index, m.index + m[0].length);
	}

	const at = new Map<number, number>();
	for (const m of code.matchAll(/__S(\d+)__/g)) at.set(Number(m[1]), m.index);
	const paths: Array<{ path: string; at: number }> = [];
	literals.forEach((l, n) => {
		if (/^(?:[~/.$]|[A-Za-z0-9_-]+\/)[^\s'"]*\.[A-Za-z0-9]{1,8}$/.test(l.value) || /^[A-Za-z0-9_.-]+\.(?:md|markdown|mdx|txt|rst|adoc|html?|json)$/i.test(l.value)) {
			const pos = at.get(n) ?? 0;
			// A literal glued onto another value, as in `d + "/body.md"`, is the tail of a path, not a path from the root.
			const tail = /\+\s*$/.test(code.slice(Math.max(0, pos - 16), pos));
			paths.push({ path: tail ? l.value.replace(/^\.?\/+/, "") : l.value, at: pos });
		}
	});

	const bodies: Array<{ text: string; at: number }> = [];
	literals.forEach((l, n) => {
		if (!l.triple || used.has(n)) return;
		const pos = at.get(n) ?? 0;
		// A string that stands alone as a statement, such as a docstring, is never written.
		const lineStart = code.lastIndexOf("\n", pos - 1) + 1;
		const lineEnd = code.indexOf("\n", pos);
		const alone = code.slice(lineStart, lineEnd < 0 ? code.length : lineEnd).trim() === `__S${n}__` && depthAt(code, pos) === 0;
		if (!alone) bodies.push({ text: l.value, at: pos });
	});
	const readsFile = /\.read(?:_text|lines)?\s*\(/.test(code);
	return { payload, replacements, bodies, paths, readsFile };
}

/**
 * The dict literal or `dict(…)` call that starts at `start` in a script whose
 * literals are placeholders, through its closing bracket, or null when none
 * starts there. Placeholders hold no brackets, so counting them is exact.
 */
function objectAt(code: string, start: number): string | null {
	const call = /^dict\s*\(/.exec(code.slice(start));
	const open = call ? start + call[0].length - 1 : code[start] === "{" ? start : -1;
	if (open < 0) return null;
	const closer = code[open] === "{" ? "}" : ")";
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		const ch = code[i]!;
		if (ch === code[open]) depth++;
		else if (ch === closer && --depth === 0) return code.slice(start, i + 1);
	}
	return null;
}

/** How many brackets are open at a point of a script whose literals are placeholders. */
function depthAt(code: string, index: number): number {
	let depth = 0;
	for (let i = 0; i < index; i++) {
		const ch = code[i];
		if (ch === "{" || ch === "(" || ch === "[") depth++;
		else if (ch === "}" || ch === ")" || ch === "]") depth--;
	}
	return depth;
}
