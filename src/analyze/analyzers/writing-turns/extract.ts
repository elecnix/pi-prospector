/**
 * The prose in a text a model wrote for a reader.
 *
 * A pull request body or a document mixes sentences with code: fenced blocks,
 * command lines, a script in an HTML page. A later step reads the sentences, so
 * the code comes out here, and the record counts what was taken out. Inline
 * code spans stay, because they sit inside a sentence and the sentence needs
 * them.
 *
 * Two lines are machine-written boilerplate rather than prose: a git trailer
 * (`Co-authored-by:`, `Signed-off-by:`) and the fixed attribution line a coding
 * agent appends to a pull request. Both come out too. A signature the agent
 * wrote (`From: …`) stays, because it is part of the text the reader sees.
 */

import { Type, type Static } from "typebox";

export const TextFormat = Type.Union([Type.Literal("markdown"), Type.Literal("html"), Type.Literal("plain")]);
export type TextFormat = Static<typeof TextFormat>;

export const ProseExtraction = Type.Object({
	/** The prose, with code and boilerplate taken out and blank runs collapsed. */
	text: Type.String(),
	/** Fenced code blocks, or `<pre>`/`<script>`/`<style>` elements, taken out. */
	codeBlocksRemoved: Type.Number(),
});
export type ProseExtraction = Static<typeof ProseExtraction>;

/** A fence line: three or more backticks or tildes, indented at most three spaces. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/** Lines a machine appends to a text, which no reader reads as the author's prose. */
const BOILERPLATE_LINES: readonly RegExp[] = [
	/^\s*(?:co-authored-by|signed-off-by|reviewed-by|change-id)\s*:/i,
	// The Markdown line, and the same line once an HTML page's tags are out.
	/^\s*🤖\s*generated with \[?claude code\b/i,
];

/** The text without the boilerplate lines an agent appends. */
function dropBoilerplate(text: string): string {
	return text
		.split("\n")
		.filter((line) => !BOILERPLATE_LINES.some((re) => re.test(line)))
		.join("\n");
}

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

/** Elements whose content is code, styling or a picture rather than prose. */
const HTML_CODE_ELEMENTS = /<(script|style|pre|svg|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

/** Elements that end a line of text when a browser lays them out. */
const HTML_BLOCK_TAGS =
	/<\/?(?:p|div|section|article|header|footer|main|aside|nav|li|ul|ol|dl|dt|dd|h[1-6]|br|hr|tr|table|thead|tbody|blockquote|figure|figcaption|details|summary|form|label|button|option)\b[^>]*>/gi;

/** The text a reader sees in an HTML page, without its code, styles or markup. */
function htmlProse(html: string): ProseExtraction {
	let removed = 0;
	const withoutCode = html
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(HTML_CODE_ELEMENTS, () => {
			removed++;
			return "\n";
		});
	const text = decodeEntities(withoutCode.replace(HTML_BLOCK_TAGS, "\n").replace(/<[^>]+>/g, ""));
	return { text: tidy(dropBoilerplate(text)), codeBlocksRemoved: removed };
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

/** The prose of one text, in the format it was written in. */
export function proseOf(raw: string, format: TextFormat): ProseExtraction {
	const normalized = raw.replace(/\r\n?/g, "\n");
	if (format === "html") return htmlProse(normalized);
	const { text, removed } = format === "markdown" ? dropFences(normalized) : { text: normalized, removed: 0 };
	return { text: tidy(dropBoilerplate(text)), codeBlocksRemoved: removed };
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
 * not a script, and at least two sentences once its code blocks are out.
 */
export function isProseLike(text: string): boolean {
	if (parseJsonObject(text) !== null) return false;
	if (/^\s*#!/.test(text)) return false;
	const prose = proseOf(text, "markdown").text;
	if (looksLikeCode(prose)) return false;
	const sentences = prose.match(/[A-Za-z][^.!?\n]{24,}[.!?](?=\s|$)/g) ?? [];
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
