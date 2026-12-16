/**
 * The text a reader sees, from what a model wrote.
 *
 * A record keeps everything its reader sees and may judge: code blocks, a git
 * trailer, an attribution line, a signature. Markdown and plain text stay as
 * written. An HTML page becomes its visible text, without the scripts, styles
 * and comments a reader never sees, and a `<pre>` block becomes a fenced
 * block, so a later step finds the code in every format by its fences.
 *
 * Whether a file holds prose at all is judged on its sentences alone, with its
 * fenced code out.
 */

import { Type, type Static } from "typebox";

export const TextFormat = Type.Union([Type.Literal("markdown"), Type.Literal("html"), Type.Literal("plain")]);
export type TextFormat = Static<typeof TextFormat>;

export const ReaderText = Type.Object({
	/** The text as its reader sees it. */
	text: Type.String(),
	/** Fenced code blocks in the text, a `<pre>` block of a page included. */
	codeBlocks: Type.Number(),
});
export type ReaderText = Static<typeof ReaderText>;

/** A fence line: three or more backticks or tildes, indented at most three spaces. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/** Remove fenced code blocks from Markdown, counting them. An unclosed fence runs to the end. */
function dropFences(text: string): { text: string; removed: number } {
	const out: string[] = [];
	let removed = 0;
	let fence: { char: string; length: number } | null = null;
	for (const line of text.split("\n")) {
		if (fence) {
			const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
			if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) fence = null;
			continue;
		}
		const open = FENCE_OPEN.exec(line);
		if (open) {
			fence = { char: open[1]![0]!, length: open[1]!.length };
			removed++;
			out.push("");
			continue;
		}
		out.push(line);
	}
	return { text: out.join("\n"), removed };
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	mdash: "—",
	ndash: "–",
	hellip: "…",
	rsquo: "’",
	lsquo: "‘",
	rdquo: "”",
	ldquo: "“",
	middot: "·",
	rarr: "→",
	larr: "←",
	times: "×",
};

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, body: string) => {
		if (body[0] === "#") {
			const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		// An own-property check, so a name such as `constructor` is not looked up on Object.prototype.
		const name = body.toLowerCase();
		return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name]! : whole;
	});
}

/** Elements a browser never shows. */
const HTML_HIDDEN_ELEMENTS = /<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

/** A block element, which marks a text as HTML even without a page around it. */
const HTML_BLOCK_MARKUP = /<(?:p|div|pre|h[1-6]|li|ul|ol|table|section|article|blockquote|br)\b[^>]*>/i;

/** A preformatted block, which a reader sees line for line as written. */
const HTML_PRE = /<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi;

/** Elements that end a line of text when a browser lays them out. */
const HTML_BLOCK_TAGS =
	/<\/?(?:p|div|section|article|header|footer|main|aside|nav|li|ul|ol|dl|dt|dd|h[1-6]|br|hr|tr|caption|table|thead|tbody|tfoot|blockquote|figure|figcaption|details|summary|form|label|button|option)\b[^>]*>/gi;

/** A code block between fences longer than any backtick run inside it. */
function fenced(code: string): string {
	const longest = Math.max(0, ...[...code.matchAll(/`{3,}/g)].map((m) => m[0].length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}\n${code}\n${fence}`;
}

/**
 * The text a reader sees in an HTML page. A `<pre>` block keeps its lines and
 * spacing as a fenced block; everything else is laid out a line per block.
 */
function htmlText(html: string): ReaderText {
	const blocks: string[] = [];
	// A placeholder holds each `<pre>` block's place while the rest is tidied.
	const marked = html
		.replace(/\u0000/g, "")
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(HTML_HIDDEN_ELEMENTS, "\n")
		.replace(HTML_PRE, (_whole, inner: string) => {
			const code = decodeEntities(inner.replace(/<[^>]+>/g, ""))
				.replace(/^\n/, "")
				.replace(/\n$/, "");
			blocks.push(fenced(code));
			return `\n\u0000${blocks.length - 1}\u0000\n`;
		});
	// A table cell starts a line of its own; a row ends a block.
	const text = tidy(decodeEntities(marked.replace(HTML_BLOCK_TAGS, "\n").replace(/<t[dh]\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, "")));
	return { text: text.replace(/\u0000(\d+)\u0000/g, (_whole, n: string) => blocks[Number(n)]!), codeBlocks: blocks.length };
}

/** Trim each line's trailing space and collapse runs of blank lines. */
function tidy(text: string): string {
	return text
		.split("\n")
		.map((l) => l.replace(/[ \t]+$/g, ""))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * The text of one write as its reader sees it, in the format it was written
 * in. Markdown and plain text lose only their blank lines at the start and
 * their trailing space at the end.
 */
export function readerText(raw: string, format: TextFormat): ReaderText {
	const normalized = raw.replace(/\r\n?/g, "\n");
	if (format === "html") return htmlText(normalized);
	return { text: normalized.replace(/^(?:[ \t]*\n)+/, "").trimEnd(), codeBlocks: dropFences(normalized).removed };
}

/** The format a file's text is written in, from its extension. */
export function formatOfPath(path: string, htmlExtensions: readonly string[]): TextFormat {
	const ext = extensionOf(path);
	if (ext !== null && htmlExtensions.includes(ext)) return "html";
	if (ext === ".txt") return "plain";
	return "markdown";
}

/** A path's extension, lower case with its dot, or null when it has none. */
export function extensionOf(path: string): string | null {
	const base = path.split(/[\\/]/).pop() ?? "";
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return null;
	return base.slice(dot).toLowerCase();
}

/** Whether a text reads as an HTML page rather than Markdown. */
export function looksLikeHtml(text: string): boolean {
	return /^\s*(?:<!doctype html|<html\b)/i.test(text);
}

/** A JSON object, or null when the text is not one. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
	try {
		const v: unknown = JSON.parse(text);
		return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/**
 * Whether a text reads as prose rather than data or code: not a JSON object,
 * not a script, and at least two sentences of 25 characters or more once its
 * code blocks are out. The length keeps headings, labels and code comments from
 * counting. The test gates only the texts no command is seen to send: a file
 * left unsent, and a draft a later call reads by a path the transcript never
 * shows. A text a command sends is recorded whatever its length.
 */
export function isProseLike(text: string): boolean {
	if (parseJsonObject(text) !== null) return false;
	if (/^\s*#!/.test(text)) return false;
	// Markup is judged by what a browser shows, with its `<pre>` blocks fenced and then left out.
	// Outside an HTML page, a tag inside Markdown code is quoted, not markup, so code goes first.
	const normalized = text.replace(/\r\n?/g, "\n");
	const page = looksLikeHtml(normalized);
	// A code span keeps its length, so a sentence that quotes code still counts as long as it reads.
	const outside = page ? normalized : dropFences(normalized).text.replace(/(`+)(?!`)[^\n]*?[^`]\1(?!`)/g, (span) => "x".repeat(span.length));
	const marked = page || HTML_BLOCK_MARKUP.test(outside);
	const prose = dropFences(marked ? htmlText(outside).text : outside).text;
	if (looksLikeCode(prose)) return false;
	// A sentence may run across a hard wrap, but not across a blank line, a list item or a heading.
	// A stop that a lowercase word follows, as in `prints "done." and exits`, does not end the sentence.
	// A stop may be an ellipsis, and closing quotes, brackets or emphasis (`.**`) may follow it.
	const sentences = prose.match(/[A-Za-z](?:[^.!?…\n]|[.!?…]+["'”’)\]*_]*(?=[ \t]+[a-z])|\n(?![ \t]*(?:\n|$|[-*+>#|]|\d+[.)]\s))){23,}[.!?…]+["'”’)\]*_]*(?=\s|$)/g) ?? [];
	return sentences.length >= 2;
}

/** Lines that read as source code: a declaration, a comment marker, or a line that ends in a brace or a semicolon. */
const CODE_LINE = /^\s*(?:\/\/|\/\*|func\s|def\s|class\s|import\s|from\s+\S+\s+import|package\s|return\b|const\s|let\s|var\s|if\s*\(|for\s*\(|resource\s+"|[}\])]+[;,]?\s*$)|[{;]\s*$/;

/** Whether most non-blank lines of a text read as source code rather than prose. */
export function looksLikeCode(text: string): boolean {
	const lines = text.split("\n").filter((l) => l.trim() !== "");
	if (lines.length === 0) return false;
	// A line that opens with `*` is a block comment's body only inside a block
	// comment; anywhere else it is a Markdown bullet.
	const blockComment = lines.some((l) => /^\s*\/\*/.test(l));
	const code = lines.filter((l) => CODE_LINE.test(l) || (blockComment && /^\s*\*(?:\s|\/|$)/.test(l))).length;
	return code / lines.length >= 0.3;
}
