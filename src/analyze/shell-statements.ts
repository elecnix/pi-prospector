/**
 * The statements one shell command runs.
 *
 * An agent can batch work in two ways: it can ask for several tool calls in
 * one step, or it can pack several commands into one shell call. This module
 * counts the second. A statement is a command the shell runs on its own,
 * separated from the next by `&&`, `||`, `;`, a background `&`, or a newline.
 * A pipeline is one statement, and its programs are counted apart.
 *
 * The split reads text, not a parse tree. Heredoc bodies and quoted strings
 * are removed first, because they are data the agent passed rather than
 * commands. A command substitution, `$(...)` or backticks, belongs to the
 * statement that holds it, so separators inside it split nothing. A subshell,
 * a brace group or a function body counts each command inside it. A script
 * the call starts counts as one statement however much it runs.
 */

import { stripCommandText } from "./analyzers/time-economy/spans.js";

/** `&&`, `||`, `;`, a newline, or an `&` that sends a command to the background (not `2>&1`, `&>` or `|&`). */
const STATEMENT_SEPARATOR = /&&|\|\||[;\n]|(?<![<>&|])&(?![>&])/;

/**
 * A comment: a `#` that starts a word, up to the end of its line. A `#` inside
 * a word (`$#`, `${#arr}`, `a#b`) is not a comment. Quoted strings are gone by
 * the time this runs, so a `#` inside quotes cannot match.
 */
const COMMENT = /(^|[\s;&|()])#[^\n]*/g;

/** A backtick command substitution. Backticks do not nest without escapes. */
const BACKTICK_SUBSTITUTION = /`[^`]*`/g;

/**
 * The command with every `$(...)` and backtick substitution collapsed to `_`,
 * nested ones included, so its inner separators cannot split the statement
 * around it. An unclosed substitution runs to the end of the command.
 */
function collapseSubstitutions(command: string): string {
	let out = "";
	let depth = 0;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (ch === "$" && command[i + 1] === "(") {
			if (depth === 0) out += "_";
			depth++;
			i++;
		} else if (depth > 0) {
			if (ch === "(") depth++;
			else if (ch === ")") depth--;
		} else out += ch;
	}
	return out.replace(BACKTICK_SUBSTITUTION, "_");
}

/** Words that close or continue a compound command and run nothing on their own. */
const BARE_KEYWORDS = new Set(["done", "fi", "esac", "then", "else", "do", "{", "}", "(", ")"]);

/** Words that open the body of a compound command and are followed by a command. */
const LEADING_KEYWORD = /^(?:then|else|do|elif)\s+/;

/** The statements a shell command runs, in order, with comments and blank lines left out. */
export function shellStatements(command: string): string[] {
	// An escaped character outside quotes is a literal (`find ... -exec rm {} \;`), so it
	// cannot separate statements. Quotes are stripped first, where a backslash can be literal.
	const stripped = stripCommandText(command.replace(/\\\r?\n/g, " "), "_")
		.replace(/\\./g, "_")
		.replace(COMMENT, "$1")
		// A line that ends in `|`, `&&` or `||` continues on the next one, so that newline separates nothing.
		.replace(/(\|\||&&|\|)[ \t]*\r?\n/g, "$1 ");
	const executable = collapseSubstitutions(stripped);
	const out: string[] = [];
	for (const raw of executable.split(STATEMENT_SEPARATOR)) {
		const segment = raw.trim().replace(LEADING_KEYWORD, "").trim();
		if (!segment || BARE_KEYWORDS.has(segment)) continue;
		out.push(segment);
	}
	return out;
}

/** The programs one statement's pipeline runs: one per `|`-separated part. */
export function pipelinePrograms(statement: string): string[] {
	return statement
		.split(/(?<!\|)\|(?!\|)/)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}
