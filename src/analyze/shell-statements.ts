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
 * commands. Commands inside `$(...)` or a function body are not seen apart
 * from the statement that holds them, and a script the call starts counts as
 * one statement however much it runs.
 */

import { stripCommandText } from "./analyzers/time-economy/spans.js";

/** `&&`, `||`, `;`, a newline, or an `&` that sends a command to the background (not `2>&1` or `&>`). */
const STATEMENT_SEPARATOR = /&&|\|\||[;\n]|(?<![<>&])&(?![>&])/;

/**
 * A comment: a `#` that starts a word, up to the end of its line. A `#` inside
 * a word (`$#`, `${#arr}`, `a#b`) is not a comment. Quoted strings are gone by
 * the time this runs, so a `#` inside quotes cannot match.
 */
const COMMENT = /(^|[\s;&|()])#[^\n]*/g;

/** Words that close or continue a compound command and run nothing on their own. */
const BARE_KEYWORDS = new Set(["done", "fi", "esac", "then", "else", "do", "{", "}", "(", ")"]);

/** Words that open the body of a compound command and are followed by a command. */
const LEADING_KEYWORD = /^(?:then|else|do|elif)\s+/;

/** The statements a shell command runs, in order, with comments and blank lines left out. */
export function shellStatements(command: string): string[] {
	const executable = stripCommandText(command.replace(/\\\r?\n/g, " "), "_").replace(COMMENT, "$1");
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
