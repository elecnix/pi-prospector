/**
 * What one shell command writes for a reader.
 *
 * Three things come out of a command, in the order its statements run:
 *
 *   - **texts**: prose the command hands to a reader directly, as a flag's
 *     value (`gh pr comment --body "…"`, `git commit -m "…"`), a heredoc fed
 *     to a flag (`--body "$(cat <<'EOF' … EOF)"`) or to standard input
 *     (`git commit -F - <<'EOF'`);
 *   - **writes**: a heredoc sent to a file (`cat > "$B" <<'EOF'`, `| tee f`),
 *     whose kind is not known until something reads the file;
 *   - **consumers**: a flag that sends a file to a reader (`--body-file "$B"`,
 *     `-F body=@f`, `--args "$(cat f)"`), which gives the file its kind.
 *
 * The detector joins writes to consumers, within the command and across the
 * session's later commands.
 */

import { Type, type Static } from "typebox";
import {
	heredocIndexOf,
	pipelineOf,
	shellStatements,
	splitHeredocs,
	splitStatement,
	type Heredoc,
	type ShellWord,
} from "./shell.js";
import { toolTexts, type Audience, type ToolText, type WritingKind } from "./tools.js";
import { isProseLike, looksLikeCode, parseJsonObject, type TextFormat } from "./extract.js";
import { readPythonScript } from "./python.js";

/** Where a flag's value comes from. */
type Value =
	| { source: "literal"; text: string }
	| { source: "heredoc"; index: number }
	// `around`: the text a word holds before and after a substitution that reads the file.
	| { source: "file"; key: string; around?: { before: string; after: string } }
	| { source: "path"; key: string }
	| { source: "stdin" }
	| { source: "unknown" };

export const ShellText = Type.Object({
	order: Type.Number(),
	kind: Type.String(),
	field: Type.String(),
	audience: Type.Union([Type.Literal("person"), Type.Literal("agent")]),
	format: Type.Union([Type.Literal("markdown"), Type.Literal("html"), Type.Literal("plain")]),
	text: Type.String(),
	via: Type.Union([Type.Literal("shell_flag"), Type.Literal("heredoc")]),
});
export type ShellText = Static<typeof ShellText> & { kind: WritingKind };

export const ShellWrite = Type.Object({
	order: Type.Number(),
	/** The file as the command names it, with the command's own variables resolved. */
	key: Type.String(),
	text: Type.String(),
	append: Type.Boolean(),
	/** For a passage a script swapped in, the passage it replaced. */
	replaces: Type.Union([Type.String(), Type.Null()]),
	/** A heredoc body, or a literal of a script the heredoc fed to Python. */
	via: Type.Union([Type.Literal("heredoc"), Type.Literal("script_literal")]),
	/** Whether the write replaces the whole file, so an earlier write of it is no longer what a reader gets. */
	overwrites: Type.Boolean(),
	/** Whether the file is one this command made with `mktemp`, so no earlier call wrote it. */
	fresh: Type.Boolean(),
});
export type ShellWrite = Static<typeof ShellWrite>;

/** How a consumer reads the file it names: as one text of a kind, or as a JSON payload of a tool call. */
export type FileReader =
	| { as: "text"; kind: WritingKind; field: string; audience: Audience; format: TextFormat; around?: { before: string; after: string } }
	| { as: "json"; read: (payload: Record<string, unknown>) => ToolText[] };

export type ShellConsumer = { order: number; key: string; reader: FileReader };

export type ShellReading = { texts: ShellText[]; writes: ShellWrite[]; consumers: ShellConsumer[] };

/** A flag set for one `gh` subcommand: text flags, file flags, and the kind each gives. */
type GhFlags = Array<{ names: readonly string[]; kind: WritingKind; field: string; file: boolean; format?: TextFormat }>;

const PR_TITLE_BODY: GhFlags = [
	{ names: ["--title", "-t"], kind: "pr_title", field: "title", file: false, format: "plain" },
	{ names: ["--body", "-b"], kind: "pr_body", field: "body", file: false },
	{ names: ["--body-file", "-F"], kind: "pr_body", field: "body", file: true },
];
const ISSUE_TITLE_BODY: GhFlags = [
	{ names: ["--title", "-t"], kind: "issue_title", field: "title", file: false, format: "plain" },
	{ names: ["--body", "-b"], kind: "issue_body", field: "body", file: false },
	{ names: ["--body-file", "-F"], kind: "issue_body", field: "body", file: true },
];
const bodyOnly = (kind: WritingKind): GhFlags => [
	{ names: ["--body", "-b"], kind, field: "body", file: false },
	{ names: ["--body-file", "-F"], kind, field: "body", file: true },
];
const RELEASE: GhFlags = [
	{ names: ["--title", "-t"], kind: "release_title", field: "title", file: false, format: "plain" },
	{ names: ["--notes", "-n"], kind: "release_notes", field: "notes", file: false },
	{ names: ["--notes-file", "-F"], kind: "release_notes", field: "notes", file: true },
];

const GH_SUBCOMMANDS: Readonly<Record<string, GhFlags>> = {
	"pr create": PR_TITLE_BODY,
	"pr edit": PR_TITLE_BODY,
	"pr comment": bodyOnly("pr_comment"),
	"pr review": bodyOnly("pr_review"),
	"pr merge": [
		{ names: ["--subject", "-t"], kind: "commit_message", field: "subject", file: false, format: "plain" },
		{ names: ["--body", "-b"], kind: "commit_message", field: "body", file: false },
		{ names: ["--body-file", "-F"], kind: "commit_message", field: "body", file: true },
	],
	"issue create": ISSUE_TITLE_BODY,
	"issue edit": ISSUE_TITLE_BODY,
	"issue comment": bodyOnly("issue_comment"),
	"release create": RELEASE,
	"release edit": RELEASE,
};

/** `gh api` options that take the next word as their value. */
const GH_API_VALUE_FLAGS = new Set(["-X", "--method", "-H", "--header", "-q", "--jq", "-t", "--template", "--hostname", "--cache", "-p", "--preview", "-f", "--raw-field", "-F", "--field", "--input"]);

/** git's global options that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

/** The program's name without its directory: `/usr/bin/git` is `git`. */
function programName(word: ShellWord | undefined): string {
	if (!word) return "";
	return word.text.split("/").pop() ?? word.text;
}

/** Read one shell command for the texts, file writes and file consumers in it. */
/** The short options of `git commit` and `git merge` that take a value: `-m`, `-F`, `-c`, `-C`, `-t`. */
const GIT_COMMIT_VALUED = ["m", "F", "c", "C", "t"];

/**
 * The first option of a short-option cluster such as `-am"msg"` that takes a
 * value, and the text glued after it. Git reads the rest of the word as that
 * value, or the next word when nothing is glued. `-S` and `-u` take an
 * optional glued value and end the cluster too. Null for a long option.
 */
function shortOptionValue(word: string): { option: string | null; attached: string } | null {
	if (word.startsWith("--")) return null;
	for (let i = 1; i < word.length; i++) {
		const ch = word[i]!;
		if (GIT_COMMIT_VALUED.includes(ch) || ch === "S" || ch === "u") return { option: ch, attached: word.slice(i + 1) };
	}
	return { option: null, attached: "" };
}

export function readShellCommand(command: string): ShellReading {
	const { skeleton, heredocs } = splitHeredocs(command);
	const reading: ShellReading = { texts: [], writes: [], consumers: [] };
	const vars = new Map<string, Value>();
	let order = 0;

	const heredocText = (index: number): string | null => heredocs.find((h: Heredoc) => h.index === index)?.body ?? null;

	/** Whether a file key starts with a variable this command bound to `mktemp`. */
	const freshFile = (key: string): boolean => {
		const v = /^\$([A-Za-z_][A-Za-z0-9_]*)(?:\/|$)/.exec(key);
		return v !== null && vars.get(v[1]!)?.source === "path";
	};

	const keyOf = (raw: string): string => {
		let t = raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?[-=?+][^}]*)?\}/g, "$$$1");
		for (let pass = 0; pass < 2; pass++) {
			t = t.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole: string, name: string) => {
				const v = vars.get(name);
				if (v?.source === "literal" && !v.text.includes(`$${name}`)) return v.text;
				if (v?.source === "path") return v.key;
				return whole;
			});
		}
		return normalizePath(t.trim());
	};

	const valueOfSubstitution = (inner: string): Value => {
		const statements = shellStatements(inner);
		if (statements.length !== 1) return { source: "unknown" };
		const parts = pipelineOf(splitStatement(statements[0]!).program);
		if (parts.length !== 1) return { source: "unknown" };
		const part = parts[0]!;
		const prog = programName(part[0]);
		if (prog === "mktemp") return { source: "unknown" };
		if (prog !== "cat") return { source: "unknown" };
		for (let i = 1; i < part.length; i++) {
			const w = part[i]!;
			const hd = heredocIndexOf(w);
			if (hd !== null) return { source: "heredoc", index: hd };
			if (w.redirect === "<" && part[i + 1]) return { source: "file", key: keyOf(part[i + 1]!.text) };
		}
		const files = operandsOf(part);
		if (files.length === 1) return { source: "file", key: keyOf(files[0]!.text) };
		return { source: "unknown" };
	};

	/**
	 * A word that holds a substitution among other text. A heredoc's body takes
	 * the substitution's place, and a word around one file read becomes that
	 * file's text with the rest kept around it. Any other substitution stays as
	 * written.
	 */
	const valueOfMixed = (w: ShellWord): Value => {
		let text = w.text;
		const files: Array<{ spelled: string; key: string }> = [];
		for (const inner of w.subs) {
			const spelled = [`$(${inner})`, `\`${inner}\``].find((x) => text.includes(x));
			if (spelled === undefined) continue;
			const v = valueOfSubstitution(inner);
			if (v.source === "heredoc") {
				const body = heredocText(v.index);
				if (body !== null) text = text.replace(spelled, () => body.replace(/\n+$/, ""));
			} else if (v.source === "file") files.push({ spelled, key: v.key });
		}
		if (files.length === 0) return { source: "literal", text };
		if (files.length > 1) return { source: "unknown" };
		const at = text.indexOf(files[0]!.spelled);
		return { source: "file", key: files[0]!.key, around: { before: text.slice(0, at), after: text.slice(at + files[0]!.spelled.length) } };
	};

	const valueOf = (w: ShellWord): Value => {
		const hd = heredocIndexOf(w);
		if (hd !== null) return { source: "heredoc", index: hd };
		const t = w.text.trim();
		// A word that is one substitution and nothing else; text on either side makes it mixed.
		if (w.subs.length === 1 && (t === `$(${w.subs[0]!})` || t === `\`${w.subs[0]!}\``)) return valueOfSubstitution(w.subs[0]!);
		const v = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(t);
		if (v) return vars.get(v[1]!) ?? { source: "unknown" };
		if (w.subs.length > 0) return valueOfMixed(w);
		return { source: "literal", text: w.text };
	};

	/** The text of a value known inside this command, or null when it lives in a file or is unknown. */
	const textOf = (value: Value): { text: string; via: "shell_flag" | "heredoc" } | null => {
		if (value.source === "literal") return { text: value.text, via: "shell_flag" };
		if (value.source === "heredoc") {
			const body = heredocText(value.index);
			return body === null ? null : { text: body, via: "heredoc" };
		}
		return null;
	};

	const emitText = (kind: WritingKind, field: string, value: Value, stdin: Value | null, format: TextFormat = "markdown", audience: Audience = "person"): void => {
		const resolved = value.source === "stdin" && stdin ? stdin : value;
		const known = textOf(resolved);
		if (known) {
			reading.texts.push({ order, kind, field, audience, format, text: known.text, via: known.via });
			return;
		}
		if (resolved.source === "file") reading.consumers.push({ order, key: resolved.key, reader: { as: "text", kind, field, audience, format, ...(resolved.around ? { around: resolved.around } : {}) } });
	};

	const emitJson = (value: Value, stdin: Value | null, read: (payload: Record<string, unknown>) => ToolText[]): void => {
		const resolved = value.source === "stdin" && stdin ? stdin : value;
		const known = textOf(resolved);
		if (known) {
			const payload = parseJsonObject(known.text);
			if (!payload) return;
			for (const t of read(payload)) {
				reading.texts.push({ order, kind: t.kind, field: t.field, audience: t.audience, format: t.format, text: t.value, via: known.via });
			}
			return;
		}
		// A payload with text around the file read is not the file's JSON.
		if (resolved.source === "file" && !resolved.around) reading.consumers.push({ order, key: resolved.key, reader: { as: "json", read } });
	};

	/** A flag's value word: `--flag value` or `--flag=value`. */
	const flagValues = (words: readonly ShellWord[], names: readonly string[], from: number): ShellWord[] => {
		const values: ShellWord[] = [];
		for (let j = from; j < words.length; j++) {
			const w = words[j]!;
			if (names.includes(w.text) && words[j + 1]) {
				values.push(words[j + 1]!);
				j++;
				continue;
			}
			for (const name of names) {
				if (name.startsWith("--") && w.text.startsWith(`${name}=`)) values.push({ ...w, text: w.text.slice(name.length + 1) });
			}
		}
		return values;
	};

	const fileValue = (w: ShellWord): Value => {
		if (w.text === "-") return { source: "stdin" };
		const v = valueOf(w);
		// A file flag names a path; a variable holding a path is that path.
		if (v.source === "literal" || v.source === "path" || v.source === "unknown") return { source: "file", key: keyOf(w.text) };
		return v;
	};

	const readGh = (words: readonly ShellWord[], stdin: Value | null): void => {
		const sub = `${words[1]?.text ?? ""} ${words[2]?.text ?? ""}`;
		if (words[1]?.text === "api") {
			readGhApi(words, stdin);
			return;
		}
		const flags = GH_SUBCOMMANDS[sub];
		if (!flags) return;
		for (const flag of flags) {
			for (const w of flagValues(words, flag.names, 3)) {
				emitText(flag.kind, flag.field, flag.file ? fileValue(w) : valueOf(w), stdin, flag.format ?? "markdown");
			}
		}
	};

	const readGhApi = (words: readonly ShellWord[], stdin: Value | null): void => {
		let endpoint = "";
		let method = "";
		const fields: Array<{ name: string; word: ShellWord; typed: boolean }> = [];
		let input: ShellWord | null = null;
		for (let j = 2; j < words.length; j++) {
			const w = words[j]!;
			if (GH_API_VALUE_FLAGS.has(w.text)) {
				const next = words[j + 1];
				j++;
				if (!next) break;
				if (w.text === "-X" || w.text === "--method") method = next.text.toUpperCase();
				else if (w.text === "--input") input = next;
				else if (w.text === "-f" || w.text === "--raw-field" || w.text === "-F" || w.text === "--field") {
					const eq = next.text.indexOf("=");
					if (eq > 0) fields.push({ name: next.text.slice(0, eq), word: { ...next, text: next.text.slice(eq + 1) }, typed: w.text === "-F" || w.text === "--field" });
				}
				continue;
			}
			const inline = /^--(method|input|raw-field|field)=(.*)$/.exec(w.text);
			if (inline) {
				const rest = { ...w, text: inline[2]! };
				if (inline[1] === "method") method = rest.text.toUpperCase();
				else if (inline[1] === "input") input = rest;
				else {
					const eq = rest.text.indexOf("=");
					if (eq > 0) fields.push({ name: rest.text.slice(0, eq), word: { ...rest, text: rest.text.slice(eq + 1) }, typed: inline[1] === "field" });
				}
				continue;
			}
			if (!w.text.startsWith("-") && endpoint === "") endpoint = w.text;
		}
		const kinds = ghApiKinds(endpoint, method, fields.map((f) => f.name), input !== null);
		if (!kinds) return;
		for (const f of fields) {
			const kind = Object.hasOwn(kinds, f.name) ? kinds[f.name] : undefined;
			if (!kind) continue;
			const value: Value = f.typed && f.word.text.startsWith("@") ? fileValue({ ...f.word, text: f.word.text.slice(1) }) : valueOf(f.word);
			emitText(kind, f.name, value, stdin, formatOfKind(kind));
		}
		if (input) {
			emitJson(fileValue(input), stdin, (payload) => {
				const out: ToolText[] = [];
				for (const [name, kind] of Object.entries(kinds)) {
					const v = payload[name];
					if (typeof v === "string" && v.trim()) out.push({ field: name, kind, audience: "person", format: formatOfKind(kind), value: v });
				}
				return out;
			});
		}
	};

	const readGit = (words: readonly ShellWord[], stdin: Value | null): void => {
		let j = 1;
		while (j < words.length && words[j]!.text.startsWith("-")) {
			j += GIT_VALUE_OPTIONS.has(words[j]!.text) ? 2 : 1;
		}
		const sub = words[j]?.text;
		if (sub !== "commit" && sub !== "merge") return;
		const messages: Value[] = [];
		let file: Value | null = null;
		for (let k = j + 1; k < words.length; k++) {
			const w = words[k]!.text;
			const short = /^-[A-Za-z]/.test(w) ? shortOptionValue(w) : null;
			if (short !== null && (short.option === "m" || short.option === "F")) {
				// `-m msg`, `-mmsg`, `-am msg`, `-am"msg"`, and the same for `-F`.
				const word = short.attached !== "" ? { ...words[k]!, text: short.attached } : words[k + 1];
				if (short.attached === "") k++;
				if (word && short.option === "m") messages.push(valueOf(word));
				else if (word) file = fileValue(word);
			} else if (short !== null && short.option !== null && short.attached === "" && GIT_COMMIT_VALUED.includes(short.option)) {
				k++;
			} else if (w === "--message") {
				const next = words[k + 1];
				if (next) messages.push(valueOf(next));
				k++;
			} else if (w.startsWith("--message=")) {
				messages.push(valueOf({ ...words[k]!, text: w.slice("--message=".length) }));
			} else if (w === "--file") {
				const next = words[k + 1];
				if (next) file = fileValue(next);
				k++;
			} else if (w.startsWith("--file=")) {
				file = fileValue({ ...words[k]!, text: w.slice("--file=".length) });
			}
		}
		if (messages.length > 0) {
			const parts = messages.map((m) => textOf(m.source === "stdin" && stdin ? stdin : m));
			if (parts.every((p) => p !== null)) {
				const via = parts.some((p) => p!.via === "heredoc") ? "heredoc" : "shell_flag";
				reading.texts.push({ order, kind: "commit_message", field: "message", audience: "person", format: "plain", text: parts.map((p) => p!.text).join("\n\n"), via });
			} else {
				// A part read from a file is linked to that file's write, so each
				// part is recorded on its own rather than joined.
				for (const m of messages) emitText("commit_message", "message", m, stdin, "plain");
			}
		}
		if (file) emitText("commit_message", "message", file, stdin, "plain");
	};

	const readMcporter = (words: readonly ShellWord[], stdin: Value | null): void => {
		if (words[1]?.text !== "call" || !words[2]) return;
		let server = "";
		let tool = "";
		let from = 3;
		const target = words[2].text;
		const dot = target.indexOf(".");
		if (dot > 0 && !target.includes("(")) {
			server = target.slice(0, dot);
			tool = target.slice(dot + 1);
		} else if (!target.includes("(")) {
			server = target;
			const next = words[3];
			if (next && !next.text.startsWith("-") && !/[=:]/.test(next.text)) {
				tool = next.text;
				from = 4;
			}
		}
		if (!tool) return;
		const read = (payload: Record<string, unknown>): ToolText[] => toolTexts(tool, server, payload);
		// mcporter reads a value that starts with `@` from the file it names.
		const argsValue = (w: ShellWord): Value => (w.text.startsWith("@") ? fileValue({ ...w, text: w.text.slice(1) }) : valueOf(w));
		const pairs: Record<string, unknown> = {};
		// Where each pair's value came from: the command line, or a heredoc it reads.
		const pairVia = new Map<string, ShellText["via"]>();
		for (let k = from; k < words.length; k++) {
			const w = words[k]!;
			if (w.text === "--args" && words[k + 1]) {
				emitJson(argsValue(words[k + 1]!), stdin, read);
				k++;
				continue;
			}
			if (w.text.startsWith("--args=")) {
				emitJson(argsValue({ ...w, text: w.text.slice("--args=".length) }), stdin, read);
				continue;
			}
			if (w.text.startsWith("-")) {
				// mcporter's own options (`--timeout 60000`, `--output json`) take a value.
				if (!w.text.includes("=") && words[k + 1] && !words[k + 1]!.text.startsWith("-")) k++;
				continue;
			}
			const pair = /^([A-Za-z_][A-Za-z0-9_]*)[=:]([\s\S]*)$/.exec(w.text);
			if (!pair) continue;
			const value = argsValue({ ...w, text: pair[2]! });
			const known = textOf(value);
			if (known) {
				pairs[pair[1]!] = known.text;
				pairVia.set(pair[1]!, known.via);
				continue;
			}
			if (value.source !== "file") continue;
			// The field's kind is the kind the tool table gives that argument.
			const spec = read({ [pair[1]!]: "x" })[0];
			if (spec) reading.consumers.push({ order, key: value.key, reader: { as: "text", kind: spec.kind, field: spec.field, audience: spec.audience, format: spec.format, ...(value.around ? { around: value.around } : {}) } });
		}
		if (Object.keys(pairs).length > 0) {
			for (const t of read(pairs)) {
				const via = pairVia.get(t.field.split(/[.[]/)[0]!) ?? "shell_flag";
				reading.texts.push({ order, kind: t.kind, field: t.field, audience: t.audience, format: t.format, text: t.value, via });
			}
		}
	};

	const readProgram = (part: readonly ShellWord[], stdin: Value | null): void => {
		const prog = programName(part[0]);
		const words = [{ ...part[0]!, text: prog }, ...part.slice(1)];
		if (prog === "gh") readGh(words, stdin);
		else if (prog === "git") readGit(words, stdin);
		else if (prog === "mcporter" || (prog === "npx" && words[1]?.text === "mcporter")) readMcporter(prog === "npx" ? words.slice(1) : words, stdin);
	};

	/** What a program reads on standard input from its own redirection: `< file` or `<<< word`. */
	const redirectedInput = (part: readonly ShellWord[]): Value | null => {
		for (let k = 1; k + 1 < part.length; k++) {
			const op = part[k]!.redirect;
			if (op === "<" || op === "0<") return { source: "file", key: keyOf(part[k + 1]!.text) };
			if (op === "<<<") return valueOf(part[k + 1]!);
		}
		return null;
	};

	/** The stdout targets of a program's redirections: `> f`, `>> f`, `>| f`, `&> f`. */
	const stdoutTargets = (part: readonly ShellWord[]): Array<{ key: string; append: boolean }> => {
		const out: Array<{ key: string; append: boolean }> = [];
		for (let k = 0; k < part.length; k++) {
			const op = part[k]!.redirect;
			if (op === null || !part[k + 1]) continue;
			const key = keyOf(part[k + 1]!.text);
			if (/^(?:1?>|1?>>|1?>\||&>|&>>)$/.test(op) && !isDevice(key)) out.push({ key, append: op.endsWith(">>") });
		}
		return out;
	};

	const teeTargets = (part: readonly ShellWord[]): Array<{ key: string; append: boolean }> => {
		const append = part.some((w) => w.text === "-a" || w.text === "--append");
		const out: Array<{ key: string; append: boolean }> = [];
		// A redirection and its target are tee's own stdout, not a file it copies to.
		for (const w of operandsOf(part)) {
			const key = keyOf(w.text);
			if (!isDevice(key)) out.push({ key, append });
		}
		return out;
	};

	/**
	 * A Python script fed by a heredoc: its payload, replacements and prose
	 * literals become writes of the file it writes, which a later consumer may
	 * send to a reader.
	 */
	const readPython = (part: readonly ShellWord[], heredoc: number): void => {
		const body = heredocText(heredoc);
		if (body === null) return;
		// The heredoc is the program when Python names no script, or names `-`.
		// A script file, `-c` or `-m` makes the heredoc that program's data.
		const operands: ShellWord[] = [];
		for (let k = 1; k < part.length; k++) {
			if (part[k]!.redirect !== null) {
				k++;
				continue;
			}
			if (heredocIndexOf(part[k]!) === null) operands.push(part[k]!);
		}
		let k = 0;
		for (; k < operands.length; k++) {
			const t = operands[k]!.text;
			if (/^-[A-Za-z]*[cm]$/.test(t)) return;
			if (t === "-" || !t.startsWith("-")) break;
			if (t === "-W" || t === "-X") k++;
		}
		if (operands[k] !== undefined && operands[k]!.text !== "-") return;
		const args = operands
			.slice(k + 1)
			.filter((w) => !w.text.startsWith("-"))
			.map((w) => keyOf(w.text));
		const script = readPythonScript(body);
		const jsonTarget = args[0] ?? script.paths.find((p) => p.path.endsWith(".json"))?.path ?? null;
		// A script that rewrites several files names each before it edits it, so
		// a passage belongs to the last path named before it. One that names none
		// writes the file its command line passes.
		const targetAt = (at: number): string | null => {
			const named = script.paths.filter((p) => p.at < at && !p.path.endsWith(".json")).pop();
			return named?.path ?? args[0] ?? null;
		};
		const write = (key: string | null, text: string, replaces: string | null, overwrites: boolean): void => {
			if (key !== null) reading.writes.push({ order, key: keyOf(key), text, append: false, replaces, via: "script_literal", overwrites, fresh: freshFile(keyOf(key)) });
		};
		if (script.payload) write(jsonTarget, JSON.stringify(script.payload), null, true);
		for (const r of script.replacements) if (!looksLikeCode(r.text)) write(targetAt(r.at), r.text, r.replaces, false);
		// A script that reads the file and writes a literal into it adds to it.
		for (const b of script.bodies) if (isProseLike(b.text)) write(targetAt(b.at), b.text, null, !script.readsFile);
	};

	const handleStatement = (words: readonly ShellWord[]): void => {
		const { assignments, program } = splitStatement(words);
		for (const a of assignments) {
			const v = valueOf(a.value);
			if (v.source === "unknown" && a.value.subs.length === 1 && /^\s*mktemp\b/.test(a.value.subs[0]!)) {
				vars.set(a.name, { source: "path", key: `$${a.name}` });
			} else vars.set(a.name, v);
		}
		const parts = pipelineOf(program);
		let stdin: Value | null = null;
		for (let p = 0; p < parts.length; p++) {
			const part = parts[p]!;
			const prog = programName(part[0]);
			const heredocWord = part.find((w) => heredocIndexOf(w) !== null);
			const fromHeredoc: Value | null = heredocWord ? { source: "heredoc", index: heredocIndexOf(heredocWord)! } : null;
			const input: Value | null = fromHeredoc ?? redirectedInput(part) ?? stdin;
			if (prog === "cat" || (heredocWord !== undefined && part[0] === heredocWord)) {
				const targets = stdoutTargets(part);
				const body = fromHeredoc ? heredocText(fromHeredoc.index) : null;
				if (body !== null && targets.length > 0) {
					for (const t of targets) reading.writes.push({ order, key: t.key, text: body, append: t.append, replaces: null, via: "heredoc", overwrites: !t.append, fresh: freshFile(t.key) });
					stdin = null;
				} else if (input) {
					stdin = input;
				} else {
					// `cat "$F" | gh pr comment 1 -F -` sends the file on.
					const files = operandsOf(part);
					stdin = files.length === 1 ? { source: "file", key: keyOf(files[0]!.text) } : null;
				}
				continue;
			}
			if (prog === "tee") {
				const body = input && input.source === "heredoc" ? heredocText(input.index) : null;
				if (body !== null) for (const t of teeTargets(part)) reading.writes.push({ order, key: t.key, text: body, append: t.append, replaces: null, via: "heredoc", overwrites: !t.append, fresh: freshFile(t.key) });
				stdin = input;
				continue;
			}
			if (/^python(?:3(?:\.\d+)?)?$/.test(prog) && fromHeredoc) {
				readPython(part, fromHeredoc.index);
				stdin = null;
				continue;
			}
			readProgram(part, input);
			stdin = null;
		}
		order++;
	};

	const visit = (text: string): void => {
		for (const words of shellStatements(text)) {
			// A substitution runs before the statement that holds it.
			for (const w of words) for (const sub of w.subs) visit(sub);
			handleStatement(words);
		}
	};
	visit(skeleton);
	return reading;
}

/** The kinds of text a `gh api` call's fields carry, by endpoint, or null when the call writes none. */
export function ghApiKinds(endpoint: string, method: string, fieldNames: readonly string[], hasInput = false): Record<string, WritingKind> | null {
	const path = endpoint.replace(/^https?:\/\/[^/]+/, "").replace(/^\/+/, "").split("?")[0] ?? "";
	// gh sends a POST when the call carries fields or an input body and names no method.
	const writes = method === "" ? fieldNames.length > 0 || hasInput : method !== "GET";
	if (!writes) return null;
	if (path === "graphql") return { body: "pr_comment" };
	if (/\/pulls\/(?:\d+\/comments(?:\/\d+\/replies)?|comments\/\d+)$/.test(path)) return { body: "pr_comment" };
	if (/\/pulls\/\d+\/reviews(?:\/\d+)?$/.test(path)) return { body: "pr_review" };
	if (/\/pulls(?:\/\d+)?$/.test(path)) return { title: "pr_title", body: "pr_body" };
	if (/\/issues\/(?:\d+\/comments|comments\/\d+)$/.test(path)) return { body: "issue_comment" };
	if (/\/issues(?:\/\d+)?$/.test(path)) return { title: "issue_title", body: "issue_body" };
	if (/\/releases(?:\/\d+)?$/.test(path)) return { name: "release_title", body: "release_notes" };
	return null;
}

/** A title is one line of plain text; every other field may hold Markdown. */
function formatOfKind(kind: string): TextFormat {
	return kind.endsWith("_title") ? "plain" : "markdown";
}

/**
 * A path spelled one way: no repeated slash, no `.` step, and a `..` step folded
 * into the step before it, unless that step is a variable such as `$D`.
 */
function normalizePath(path: string): string {
	const steps = path.replace(/\/{2,}/g, "/").split("/");
	const out: string[] = [];
	for (const [i, step] of steps.entries()) {
		if (step === "." && steps.length > 1) continue;
		const last = out[out.length - 1];
		if (step === ".." && i > 0 && last !== undefined && last !== "" && last !== ".." && !last.startsWith("$")) {
			out.pop();
			continue;
		}
		out.push(step);
	}
	return out.join("/");
}

/** A program's operands: the words after its name, without options, redirections with their targets, or heredocs. */
function operandsOf(part: readonly ShellWord[]): ShellWord[] {
	const out: ShellWord[] = [];
	for (let k = 1; k < part.length; k++) {
		const w = part[k]!;
		if (w.redirect !== null) {
			k++;
			continue;
		}
		if (heredocIndexOf(w) === null && !w.text.startsWith("-")) out.push(w);
	}
	return out;
}

/** A device such as `/dev/null` takes output but holds no file a reader gets. */
function isDevice(key: string): boolean {
	return key.startsWith("/dev/");
}
