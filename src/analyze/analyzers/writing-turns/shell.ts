/**
 * A shell command, read for the text it sends to a reader.
 *
 * An agent rarely passes a pull request body as a plain flag. It writes the
 * body into a heredoc, sends the heredoc to a temporary file, and names that
 * file in a later flag; or it puts the heredoc inside a command substitution
 * as a flag's value; or it stores the substitution in a variable first. This
 * module reads enough of the shell to follow those paths:
 *
 *   - heredoc bodies come out of the command first, each replaced by a
 *     placeholder word, so the rest can be read as words without a body's lines
 *     being taken for commands;
 *   - the rest is split into statements and words, with quotes removed and
 *     command substitutions kept whole, and every substitution is read again as
 *     a command of its own;
 *   - variables are followed through assignments in the same command, so
 *     `B=$(mktemp)`, `cat > "$B" <<EOF` and `--body-file "$B"` name one file.
 *
 * It is not a shell. It reads the forms agents write, and a form it does not
 * read yields nothing rather than a guess.
 */

import { Type, type Static } from "typebox";

export const Heredoc = Type.Object({
	index: Type.Number(),
	delimiter: Type.String(),
	body: Type.String(),
	/** False when the delimiter was quoted, so the shell expands nothing in the body. */
	expands: Type.Boolean(),
});
export type Heredoc = Static<typeof Heredoc>;

export const ShellWord = Type.Object({
	/** The word with quotes removed and escapes resolved. Substitutions stay as written. */
	text: Type.String(),
	/** The inner text of each command substitution the word holds. */
	subs: Type.Array(Type.String()),
	/** A redirection operator (`>`, `>>`, `2>`, `<`), whose target is the next word. */
	redirect: Type.Union([Type.String(), Type.Null()]),
	/** A pipe between two programs of one statement. */
	pipe: Type.Boolean(),
});
export type ShellWord = Static<typeof ShellWord>;

/** The placeholder a heredoc leaves in the command, numbered in order of appearance. */
const HEREDOC_WORD = /^<<__HD(\d+)__$/;

export function heredocIndexOf(word: ShellWord): number | null {
	const m = HEREDOC_WORD.exec(word.text);
	return m ? Number(m[1]) : null;
}

/** A quoting or substitution context. `arith` marks `$((…))` and `((…))`, where `<<` is a shift. */
type Ctx = { kind: "sh" | "dq" | "sq" | "ansi" | "bt"; depth: number; arith?: boolean };

/**
 * Take every heredoc body out of a command.
 *
 * The operator stays as a placeholder word `<<__HD<n>__`, and the body and its
 * closing line leave the command. Quote and substitution state carries across
 * lines, so a `<<` inside a quoted string is no heredoc while one inside a
 * `$(…)` within a quoted string is. A body closes at a line that is exactly its
 * delimiter, or at a line that starts with the delimiter and a `)` closing the
 * substitution around it, which is how agents close `$(cat <<'EOF' … EOF)`.
 */
export function splitHeredocs(command: string): { skeleton: string; heredocs: Heredoc[] } {
	const lines = command.replace(/\r\n?/g, "\n").split("\n");
	const out: string[] = [];
	const heredocs: Heredoc[] = [];
	const stack: Ctx[] = [{ kind: "sh", depth: 0 }];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!;
		// `inSubstitution`: the operator sat inside `$(`, so a line `EOF)` also ends the body.
		const pending: Array<{ index: number; delimiter: string; stripTabs: boolean; expands: boolean; inSubstitution: boolean }> = [];
		let rebuilt = "";
		for (let p = 0; p < line.length; p++) {
			const top = stack[stack.length - 1]!;
			const ch = line[p]!;
			if (top.kind === "sq") {
				rebuilt += ch;
				if (ch === "'") stack.pop();
				continue;
			}
			if (top.kind === "ansi") {
				rebuilt += ch;
				if (ch === "\\") {
					rebuilt += line[p + 1] ?? "";
					p++;
				} else if (ch === "'") stack.pop();
				continue;
			}
			if (top.kind === "bt") {
				rebuilt += ch;
				if (ch === "`") stack.pop();
				continue;
			}
			if (ch === "\\") {
				rebuilt += ch + (line[p + 1] ?? "");
				p++;
				continue;
			}
			if (top.kind === "dq") {
				if (ch === '"') stack.pop();
				else if (ch === "$" && line[p + 1] === "(") {
					const arith = line[p + 2] === "(";
					stack.push({ kind: "sh", depth: arith ? 2 : 1, arith });
					rebuilt += arith ? "$((" : "$(";
					p += arith ? 2 : 1;
					continue;
				} else if (ch === "`") stack.push({ kind: "bt", depth: 0 });
				rebuilt += ch;
				continue;
			}
			// Shell context: the top level, or inside a command substitution.
			if (ch === "'") {
				stack.push({ kind: "sq", depth: 0 });
			} else if (ch === "$" && line[p + 1] === "'") {
				stack.push({ kind: "ansi", depth: 0 });
				rebuilt += "$'";
				p++;
				continue;
			} else if (ch === '"') {
				stack.push({ kind: "dq", depth: 0 });
			} else if (ch === "`") {
				stack.push({ kind: "bt", depth: 0 });
			} else if (ch === "$" && line[p + 1] === "(") {
				const arith = line[p + 2] === "(";
				stack.push({ kind: "sh", depth: arith ? 2 : 1, arith });
				rebuilt += arith ? "$((" : "$(";
				p += arith ? 2 : 1;
				continue;
			} else if (ch === "(" && line[p + 1] === "(" && /(?:^|[\s;&|(!])(?:if|elif|while|until|then|do|else)?$/.test(line.slice(0, p))) {
				// `((…))` at a command's start is arithmetic too, including right after a reserved word or `!`.
				stack.push({ kind: "sh", depth: 2, arith: true });
				rebuilt += "((";
				p++;
				continue;
			} else if (ch === "(" && stack.length > 1) {
				top.depth++;
			} else if (ch === ")" && stack.length > 1) {
				top.depth--;
				if (top.depth === 0) stack.pop();
			} else if (ch === "#" && (p === 0 || /[\s;&|()]/.test(line[p - 1]!))) {
				// A comment runs to the end of its line, and a `<<` in it is no heredoc.
				rebuilt += line.slice(p);
				break;
			} else if (ch === "<" && line[p + 1] === "<" && line[p + 2] === "<") {
				// A here-string (`<<<`) feeds one word, not a body.
				rebuilt += "<<<";
				p += 2;
				continue;
			} else if (ch === "<" && line[p + 1] === "<" && !stack.some((f) => f.arith)) {
				const parsed = readDelimiter(line, p + 2);
				if (parsed) {
					const index = heredocs.length + pending.length;
					pending.push({ index, ...parsed.delimiter, inSubstitution: stack.slice(1).some((f) => f.kind === "sh") });
					rebuilt += `<<__HD${index}__`;
					p = parsed.end - 1;
					continue;
				}
			}
			rebuilt += ch;
		}
		out.push(rebuilt);
		i++;
		for (const h of pending) {
			const body: string[] = [];
			while (i < lines.length) {
				const raw = lines[i]!;
				const cmp = h.stripTabs ? raw.replace(/^\t+/, "") : raw;
				if (cmp === h.delimiter) {
					i++;
					break;
				}
				if (h.inSubstitution && cmp.startsWith(`${h.delimiter})`)) {
					// The rest of the line closes the substitution and is command text again.
					lines[i] = cmp.slice(h.delimiter.length);
					break;
				}
				body.push(cmp);
				i++;
			}
			heredocs.push({ index: h.index, delimiter: h.delimiter, body: body.join("\n"), expands: h.expands });
		}
	}
	return { skeleton: out.join("\n"), heredocs };
}

/** The delimiter after a `<<`, with the position just past it, or null when none follows. */
function readDelimiter(
	line: string,
	start: number,
): { delimiter: { delimiter: string; stripTabs: boolean; expands: boolean }; end: number } | null {
	let q = start;
	let stripTabs = false;
	if (line[q] === "-") {
		stripTabs = true;
		q++;
	}
	while (line[q] === " " || line[q] === "\t") q++;
	let delimiter = "";
	let quoted = false;
	while (q < line.length) {
		const c = line[q]!;
		if (c === "'" || c === '"') {
			const end = line.indexOf(c, q + 1);
			if (end < 0) break;
			delimiter += line.slice(q + 1, end);
			quoted = true;
			q = end + 1;
			continue;
		}
		if (c === "\\" && q + 1 < line.length) {
			delimiter += line[q + 1];
			quoted = true;
			q += 2;
			continue;
		}
		if (/[A-Za-z0-9_.-]/.test(c)) {
			delimiter += c;
			q++;
			continue;
		}
		break;
	}
	if (delimiter === "") return null;
	return { delimiter: { delimiter, stripTabs, expands: !quoted }, end: q };
}

/** Read a balanced command substitution whose `$(` ends just before `start`; returns the index of its `)`. */
function substitutionEnd(s: string, start: number): number {
	let depth = 1;
	for (let i = start; i < s.length; i++) {
		const ch = s[i]!;
		if (ch === "\\") {
			i++;
		} else if (ch === "'") {
			const end = s.indexOf("'", i + 1);
			i = end < 0 ? s.length : end;
		} else if (ch === '"') {
			i = doubleQuoteEnd(s, i + 1);
		} else if (ch === "(") {
			depth++;
		} else if (ch === ")") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return s.length;
}

/** The index of the `"` closing a double-quoted string that starts at `start`. */
function doubleQuoteEnd(s: string, start: number): number {
	for (let i = start; i < s.length; i++) {
		const ch = s[i]!;
		if (ch === "\\") i++;
		else if (ch === "$" && s[i + 1] === "(") i = substitutionEnd(s, i + 2);
		else if (ch === "`") {
			// A backtick substitution may hold quotes of its own.
			const close = s.indexOf("`", i + 1);
			if (close < 0) return s.length;
			i = close;
		} else if (ch === '"') return i;
	}
	return s.length;
}

const ANSI_ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', e: "\u001b", a: "\u0007" };

/**
 * Split a command (with its heredocs taken out) into statements of words.
 *
 * Statements end at `;`, `&&`, `||`, a background `&`, a newline, and a
 * subshell's parentheses. A pipe stays inside its statement as a word, because
 * a heredoc sent through `| tee file` is one action.
 */
export function shellStatements(skeleton: string): ShellWord[][] {
	const statements: ShellWord[][] = [];
	let words: ShellWord[] = [];
	let text = "";
	let subs: string[] = [];
	let started = false;

	const endWord = (): void => {
		if (started) words.push({ text, subs, redirect: null, pipe: false });
		text = "";
		subs = [];
		started = false;
	};
	const endStatement = (): void => {
		endWord();
		if (words.length > 0) statements.push(words);
		words = [];
	};

	const s = skeleton;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i]!;
		if (ch === "\\") {
			if (s[i + 1] === "\n") {
				i++;
				continue;
			}
			text += s[i + 1] ?? "";
			started = true;
			i++;
			continue;
		}
		if (ch === "'") {
			const end = s.indexOf("'", i + 1);
			const stop = end < 0 ? s.length : end;
			text += s.slice(i + 1, stop);
			started = true;
			i = stop;
			continue;
		}
		if (ch === "$" && s[i + 1] === "'") {
			let j = i + 2;
			for (; j < s.length && s[j] !== "'"; j++) {
				if (s[j] === "\\" && j + 1 < s.length) {
					const esc = s[j + 1]!;
					text += ANSI_ESCAPES[esc] ?? `\\${esc}`;
					j++;
				} else text += s[j];
			}
			started = true;
			i = j;
			continue;
		}
		if (ch === '"') {
			const end = doubleQuoteEnd(s, i + 1);
			for (let j = i + 1; j < end; j++) {
				const c = s[j]!;
				if (c === "\\" && j + 1 < end && /[$`"\\\n]/.test(s[j + 1]!)) {
					if (s[j + 1] !== "\n") text += s[j + 1];
					j++;
				} else if (c === "$" && s[j + 1] === "(") {
					const close = substitutionEnd(s, j + 2);
					subs.push(s.slice(j + 2, close));
					text += s.slice(j, close + 1);
					j = close;
				} else if (c === "`") {
					const close = s.indexOf("`", j + 1);
					const stop = close < 0 || close >= end ? end : close;
					subs.push(s.slice(j + 1, stop));
					text += s.slice(j, Math.min(stop + 1, end));
					j = stop;
				} else text += c;
			}
			started = true;
			i = end;
			continue;
		}
		if (ch === "$" && s[i + 1] === "(") {
			const close = substitutionEnd(s, i + 2);
			subs.push(s.slice(i + 2, close));
			text += s.slice(i, close + 1);
			started = true;
			i = close;
			continue;
		}
		if (ch === "`") {
			const end = s.indexOf("`", i + 1);
			const stop = end < 0 ? s.length : end;
			subs.push(s.slice(i + 1, stop));
			text += s.slice(i, stop + 1);
			started = true;
			i = stop;
			continue;
		}
		if (ch === "#" && !started) {
			const nl = s.indexOf("\n", i);
			i = (nl < 0 ? s.length : nl) - 1;
			continue;
		}
		if (ch === "<" && s.startsWith("<<__HD", i)) {
			const m = /^<<__HD\d+__/.exec(s.slice(i));
			if (m) {
				endWord();
				words.push({ text: m[0], subs: [], redirect: null, pipe: false });
				i += m[0].length - 1;
				continue;
			}
		}
		// A here-string: the next word is the input, never a file name.
		if (ch === "<" && s.startsWith("<<<", i)) {
			endWord();
			words.push({ text: "<<<", subs: [], redirect: "<<<", pipe: false });
			i += 2;
			continue;
		}
		const redirect = /^(?:&>>?|[0-9]*>>|[0-9]*>\||[0-9]*>&?|[0-9]*<(?!<))/.exec(s.slice(i));
		// An unquoted `>` or `<` ends the word before it. Digits that open the
		// operator name a descriptor only when they are the whole word so far,
		// written bare: a quote or a backslash makes them an argument.
		const digitsAt = i - text.length;
		const digitsOnly = started && /^[0-9]+$/.test(text) && s.slice(digitsAt, i) === text && (digitsAt === 0 || /[\s;&|()<>]/.test(s[digitsAt - 1]!));
		if (redirect && !(started && !digitsOnly && /^[0-9]/.test(redirect[0]))) {
			const op = (digitsOnly ? text : "") + redirect[0];
			if (digitsOnly) {
				text = "";
				subs = [];
				started = false;
			} else endWord();
			words.push({ text: op, subs: [], redirect: op, pipe: false });
			i += redirect[0].length - 1;
			continue;
		}
		if (ch === "|" && s[i + 1] === "|") {
			endStatement();
			i++;
			continue;
		}
		if (ch === "|") {
			endWord();
			words.push({ text: "|", subs: [], redirect: null, pipe: true });
			if (s[i + 1] === "&") i++;
			continue;
		}
		if (ch === "&" && s[i + 1] === "&") {
			endStatement();
			i++;
			continue;
		}
		if (ch === ";" || ch === "\n" || ch === "&" || ch === "(" || ch === ")") {
			endStatement();
			continue;
		}
		if (ch === " " || ch === "\t") {
			endWord();
			continue;
		}
		text += ch;
		started = true;
	}
	endStatement();
	return statements;
}

/** Words that open or close a compound command and run nothing themselves. */
const KEYWORDS = new Set(["then", "else", "elif", "do", "done", "fi", "if", "while", "until", "for", "{", "}", "!", "esac"]);

/**
 * Programs that run the command after them: the options of each that take a
 * value as the next word, and how many operands come before the command.
 */
const WRAPPERS: Readonly<Record<string, { valued: readonly string[]; operands: number }>> = {
	env: { valued: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"], operands: 0 },
	sudo: { valued: ["-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U", "--other-user"], operands: 0 },
	timeout: { valued: ["-k", "--kill-after", "-s", "--signal"], operands: 1 },
	nice: { valued: ["-n", "--adjustment"], operands: 0 },
	time: { valued: ["-f", "--format", "-o", "--output"], operands: 0 },
	exec: { valued: ["-a"], operands: 0 },
	command: { valued: [], operands: 0 },
	nohup: { valued: [], operands: 0 },
	builtin: { valued: [], operands: 0 },
};

/**
 * Whether an option's value is the next word. In a cluster of short options
 * the first one that takes a value takes the rest of the cluster, so `-Eu`
 * takes the next word and `-uroot` carries its value.
 */
function takesNextWord(option: string, valued: readonly string[]): boolean {
	if (valued.includes(option)) return true;
	if (!/^-[A-Za-z]/.test(option) || option.startsWith("--")) return false;
	for (let k = 1; k < option.length; k++) {
		if (valued.includes(`-${option[k]}`)) return k === option.length - 1;
	}
	return false;
}

/** An assignment word: `NAME=value`. */
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/;

/** A statement's leading assignments, and the program words after them (wrappers and keywords removed). */
export function splitStatement(words: readonly ShellWord[]): { assignments: Array<{ name: string; value: ShellWord }>; program: ShellWord[] } {
	const assignments: Array<{ name: string; value: ShellWord }> = [];
	let i = 0;
	while (i < words.length) {
		const w = words[i]!;
		if (KEYWORDS.has(w.text)) {
			i++;
			continue;
		}
		if (w.text === "export" || w.text === "local" || w.text === "readonly" || w.text === "declare") {
			i++;
			continue;
		}
		const m = ASSIGNMENT.exec(w.text);
		if (m && w.redirect === null) {
			assignments.push({ name: m[1]!, value: { ...w, text: m[2]! } });
			i++;
			continue;
		}
		if (Object.hasOwn(WRAPPERS, w.text)) {
			// `env -i`, `sudo -u user`, `timeout -k 5 30`: skip the options, the
			// value of each option that takes one, and the operands.
			const wrapper = WRAPPERS[w.text]!;
			i++;
			while (i < words.length && words[i]!.text.startsWith("-")) {
				const option = words[i]!.text;
				i++;
				if (option === "--") break;
				if (takesNextWord(option, wrapper.valued)) i++;
			}
			i += wrapper.operands;
			continue;
		}
		break;
	}
	return { assignments, program: words.slice(i) };
}

/** The programs of a statement's pipeline, split at its pipes. */
export function pipelineOf(program: readonly ShellWord[]): ShellWord[][] {
	const parts: ShellWord[][] = [[]];
	for (const w of program) {
		if (w.pipe) parts.push([]);
		else parts[parts.length - 1]!.push(w);
	}
	return parts.filter((p) => p.length > 0);
}
