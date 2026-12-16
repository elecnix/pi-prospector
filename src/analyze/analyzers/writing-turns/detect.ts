/**
 * Writing-turn detection: every tool call in which the model wrote text for a
 * reader, and the text it wrote.
 *
 * A model writes for a reader in three ways, and each is read differently:
 *
 *   - **a tool argument**: a card's text, a Slack reply, a ticket's
 *     description, a plan, a question. The tool table in `tools.ts` names the
 *     tools and their prose arguments;
 *   - **a shell command**: a pull request body, a comment, a commit message, a
 *     ticket sent through `mcporter`. `read-shell.ts` reads the command;
 *   - **a file**: a Markdown or HTML document, or a body file that a later
 *     command sends to a reader. A file's kind is the kind of the first
 *     command that reads it, and a file nothing reads is a document when its
 *     extension says it holds prose.
 *
 * A chat reply is not a writing turn: the conversation is where the model
 * talks to the person it works for, and the corpus is about the text it leaves
 * behind for others. Neither is command output, nor a write of code or data.
 */

import { Type, type Static } from "typebox";
import type { MessageRow } from "../../types.js";
import { buildToolStream, type ToolInvocation } from "../../tool-stream.js";
import { shortHash } from "../../input-hash.js";
import { DEFAULT_WRITING_TURNS_CONFIG, type WritingTurnsConfig } from "./config.js";
import { extensionOf, formatOfPath, isProseLike, looksLikeHtml, parseJsonObject, readerText, TextFormat } from "./extract.js";
import { readShellCommand, type FileReader } from "./read-shell.js";
import { Audience, toolNameParts, toolTexts, WritingKind } from "./tools.js";

export const WritingVia = Type.Union([
	Type.Literal("tool_argument"),
	Type.Literal("shell_flag"),
	Type.Literal("heredoc"),
	Type.Literal("script_literal"),
	Type.Literal("file_write"),
	Type.Literal("file_edit"),
]);

export const WritingText = Type.Object({
	/** Stable id of this text: the session, the call, the field, and its place among the call's texts. */
	text_id: Type.String(),
	session_id: Type.String(),
	/** The assistant message that issued the call. */
	message_id: Type.String(),
	/** The position of that message in the session, from 0. */
	message_index: Type.Number(),
	/** The provider's tool-call id, or "" when the transcript recorded none. */
	call_id: Type.String(),
	tool: Type.String(),
	timestamp: Type.Union([Type.String(), Type.Null()]),
	/** The model that wrote the text, or null when the transcript did not record it. */
	model: Type.Union([Type.String(), Type.Null()]),
	kind: WritingKind,
	audience: Audience,
	via: WritingVia,
	/** The argument, flag or field that held the text. */
	field: Type.String(),
	/** The file the text was written to, as the call named it, or null. */
	path: Type.Union([Type.String(), Type.Null()]),
	/** What sort of document a file is, from its path, or null for a text that is not a file. */
	doc_role: Type.Union([Type.String(), Type.Null()]),
	format: TextFormat,
	/** The call that sent the file to its reader, when a later command read it. */
	consumed_by_call_id: Type.Union([Type.String(), Type.Null()]),
	/** How the call ended: it succeeded, the tool reported an error, or no result was recorded. */
	outcome: Type.Union([Type.Literal("ok"), Type.Literal("error"), Type.Literal("unanswered")]),
	/**
	 * The text as its reader sees it, code blocks, trailers and signature
	 * included. A page's text is what a browser shows, with a `<pre>` block
	 * written as a fenced block.
	 */
	text: Type.String(),
	/** For an edit, the text it replaced, read the same way. */
	replaces: Type.Union([Type.String(), Type.Null()]),
	raw_chars: Type.Number(),
	/** Fenced code blocks in the text, so a later step can set them aside. */
	code_blocks: Type.Number(),
	truncated: Type.Boolean(),
	/** Hash of the prose, to find a text written twice. */
	text_hash: Type.String(),
});
export type WritingText = Static<typeof WritingText>;

/** One file write or edit, waiting for a later command to say what the file is for. */
type FileWrite = {
	ordinal: number;
	order: number;
	inv: ToolInvocation;
	key: string;
	path: string;
	text: string;
	replaces: string | null;
	via: "heredoc" | "script_literal" | "file_write" | "file_edit";
	field: string;
	/** Whether the write replaces the whole file, so an earlier write of it is no longer what a reader gets. */
	overwrites: boolean;
	/** Whether the file is a new `mktemp` file of this call, which no earlier write touched. */
	fresh: boolean;
};

type FileConsumer = { ordinal: number; order: number; inv: ToolInvocation; key: string; reader: FileReader };

/** A text before it becomes a record: what the call said, and what kind of text it is. */
type Draft = {
	inv: ToolInvocation;
	kind: WritingKind;
	audience: Audience;
	via: Static<typeof WritingVia>;
	field: string;
	path: string | null;
	format: TextFormat;
	raw: string;
	replaces: string | null;
	consumer: ToolInvocation | null;
};

/** The file's name, the part after its last slash. */
function basename(key: string): string {
	return key.split("/").pop() ?? key;
}

/**
 * Whether a consumer's file is the file a write made.
 *
 * The same path matches. Across calls, the same file name matches too, because
 * one call writes `/full/path/pr-body.md` and a later one reads
 * `$TMPDIR/pr-body.md`, unless both paths are absolute: two absolute paths that
 * differ name two files. A name that is only a variable (`$B`) matches only in
 * the call that set it, because every call's `mktemp` makes a new file.
 */
function sameFile(write: FileWrite, consumer: FileConsumer): boolean {
	const sameCall = write.ordinal === consumer.ordinal;
	if (write.key === consumer.key) return sameCall || !/^\$[A-Za-z_]\w*$/.test(write.key);
	const name = basename(write.key);
	const bothAbsolute = write.key.startsWith("/") && consumer.key.startsWith("/");
	return !sameCall && !bothAbsolute && name === basename(consumer.key) && name.includes(".") && !name.startsWith("$");
}

/** Whether a file key is only a shell variable, as a `mktemp` path is in the command that made it. */
function isVariableKey(key: string): boolean {
	return /^\$[A-Za-z_]\w*$/.test(key);
}

/** What sort of document a file is, from its path. */
export function docRole(path: string): string {
	const p = path.replace(/\\/g, "/");
	if (/(^|\/)SKILL\.md$/i.test(p)) return "skill";
	if (/(^|\/)(CLAUDE|AGENTS|GEMINI)(\.local)?\.md$/i.test(p) || /(^|\/)\.(claude|pi|cursor)\/(rules|agents|commands)\//.test(p)) return "agent_instructions";
	if (/(^|\/)memory\/[^/]+\.md$/i.test(p)) return "memory";
	if (/(^|\/)\.claude\/plans\//.test(p)) return "plan";
	if (/(^|\/)README[^/]*$/i.test(p)) return "readme";
	if (/(^|\/)CHANGELOG[^/]*$/i.test(p)) return "changelog";
	if (/\.html?$/i.test(p)) return "page";
	if (/(^|\/)(docs?|adr|adrs|decisions|design)\//i.test(p)) return "docs";
	if (/notes?/i.test(basename(p))) return "notes";
	if (/^\$(?!HOME\b)[A-Za-z_]\w*(\/|$)/.test(p)) return "scratch";
	if (/^(\/tmp|\/private\/tmp|\/var\/folders|\$TMPDIR|\$\w+$|.*\/agent-tmp\/|.*\/scratchpad\/)/.test(p)) return "scratch";
	return "other";
}

/** The file path a write or edit tool names, from either harness's argument name. */
function pathArg(args: Record<string, unknown>): string | null {
	for (const key of ["file_path", "path", "notebook_path", "filePath"]) {
		const v = args[key];
		if (typeof v === "string" && v.trim()) return v;
	}
	return null;
}

/** The replacement texts an edit tool carries, with what each replaced. */
function editPairs(args: Record<string, unknown>): Array<{ field: string; text: string; replaces: string | null }> {
	const pairs: Array<{ field: string; text: string; replaces: string | null }> = [];
	const one = (n: unknown, o: unknown, field: string): void => {
		if (typeof n === "string") pairs.push({ field, text: n, replaces: typeof o === "string" ? o : null });
	};
	one(args["new_string"], args["old_string"], "new_string");
	one(args["newText"], args["oldText"], "newText");
	// The text editor tool: `str_replace` carries both, `insert` only the new passage.
	one(args["new_str"], args["old_str"], "new_str");
	one(args["new_source"], null, "new_source");
	const edits = args["edits"];
	if (Array.isArray(edits)) {
		edits.forEach((e, i) => {
			if (e === null || typeof e !== "object") return;
			const r = e as Record<string, unknown>;
			one(r["new_string"] ?? r["newText"] ?? r["new"], r["old_string"] ?? r["oldText"] ?? r["old"], `edits[${i}]`);
		});
	}
	return pairs;
}

const WRITE_TOOLS = new Set(["write", "create_file", "write_file"]);
const EDIT_TOOLS = new Set(["edit", "multiedit", "str_replace", "str_replace_based_edit_tool", "edit_file", "notebookedit"]);

/**
 * Every text the session's model wrote for a reader, in the order it wrote them.
 *
 * The result is computed once per message array and config, because `plan()`
 * and `analyze()` both read it; the framework hands every caller in one run the
 * same array.
 */
export function findWritingTexts(
	sessionId: string,
	messages: readonly MessageRow[],
	config: WritingTurnsConfig = DEFAULT_WRITING_TURNS_CONFIG,
): WritingText[] {
	const configJson = JSON.stringify(config);
	const cached = detected.get(messages);
	if (cached?.configJson === configJson && cached.sessionId === sessionId) return cached.found;
	const found = findWritingTextsUncached(sessionId, messages, config);
	detected.set(messages, { sessionId, configJson, found });
	return found;
}

const detected = new WeakMap<readonly MessageRow[], { sessionId: string; configJson: string; found: WritingText[] }>();

function findWritingTextsUncached(sessionId: string, messages: readonly MessageRow[], config: WritingTurnsConfig): WritingText[] {
	const rows = new Map<string, { row: MessageRow; index: number }>();
	messages.forEach((m, index) => {
		if (!rows.has(m.id)) rows.set(m.id, { row: m, index });
	});
	const shellNames = new Set(config.shellToolNames.map((n) => n.toLowerCase()));
	const stream = buildToolStream([...messages]);

	const drafts: Draft[] = [];
	const writes: FileWrite[] = [];
	const consumers: FileConsumer[] = [];

	const fromToolText = (inv: ToolInvocation, t: { kind: WritingKind; audience: Audience; field: string; format: TextFormat; value: string }, via: Draft["via"]): void => {
		drafts.push({ inv, kind: t.kind, audience: t.audience, via, field: t.field, path: null, format: t.format, raw: t.value, replaces: null, consumer: null });
	};

	stream.invocations.forEach((inv, ordinal) => {
		const { tool, server } = toolNameParts(inv.name);
		const command = shellNames.has(inv.name.toLowerCase()) && typeof inv.args["command"] === "string" ? (inv.args["command"] as string) : null;
		if (command !== null) {
			const reading = readShellCommand(command);
			for (const t of reading.texts) fromToolText(inv, { ...t, value: t.text }, t.via);
			for (const w of reading.writes) {
				writes.push({ ordinal, order: w.order, inv, key: w.key, path: w.key, text: w.text, replaces: w.replaces, via: w.via, field: w.via === "heredoc" ? "heredoc" : "script", overwrites: w.overwrites, fresh: w.fresh });
			}
			for (const c of reading.consumers) consumers.push({ ordinal, order: c.order, inv, key: c.key, reader: c.reader });
			return;
		}
		const path = pathArg(inv.args);
		// A whole file: a write tool's content, or the text editor tool's `create`.
		const whole =
			WRITE_TOOLS.has(tool) && typeof inv.args["content"] === "string"
				? { field: "content", text: inv.args["content"] }
				: EDIT_TOOLS.has(tool) && inv.args["command"] === "create" && typeof inv.args["file_text"] === "string"
					? { field: "file_text", text: inv.args["file_text"] }
					: null;
		if (path !== null && whole !== null) {
			writes.push({ ordinal, order: 0, inv, key: path, path, text: whole.text, replaces: null, via: "file_write", field: whole.field, overwrites: true, fresh: false });
			return;
		}
		if (path !== null && EDIT_TOOLS.has(tool)) {
			if (tool === "notebookedit" && inv.args["cell_type"] !== "markdown") return;
			for (const p of editPairs(inv.args)) {
				writes.push({ ordinal, order: 0, inv, key: path, path, text: p.text, replaces: p.replaces, via: "file_edit", field: p.field, overwrites: false, fresh: false });
			}
			return;
		}
		for (const t of toolTexts(tool, server, inv.args)) fromToolText(inv, t, "tool_argument");
	});

	// A file's kind is the kind of the first later call that sends it to a reader.
	// A write that a later full write of the same file replaced before the send
	// is not what the reader got, so it stays an unsent draft.
	const after = (a: { ordinal: number; order: number }, b: { ordinal: number; order: number }): boolean => b.ordinal > a.ordinal || (b.ordinal === a.ordinal && b.order > a.order);
	const feeds = (w: FileWrite, c: FileConsumer): boolean => after(w, c) && sameFile(w, c);
	const replacedBefore = (w: FileWrite, c: FileConsumer, same: (w2: FileWrite) => boolean): boolean =>
		writes.some((w2) => w2 !== w && w2.overwrites && after(w, w2) && after(w2, c) && same(w2));
	// A send names its file by path, or across calls by file name alone. Only a
	// write that names the file at least as exactly replaces an earlier one.
	const match = (w: FileWrite, c: FileConsumer): number => (!feeds(w, c) ? 0 : w.key === c.key ? 2 : 1);
	// When a write names the sent path itself, a write that shares only the file
	// name is another file, unless it edits a passage that file already holds.
	const editsSentFile = (w: FileWrite, c: FileConsumer): boolean =>
		w.replaces !== null && writes.some((w2) => w2 !== w && after(w2, w) && (match(w2, c) === 2 || (match(w2, c) === 1 && !w2.overwrites)) && w2.text.includes(w.replaces!));
	const links = new Map<FileWrite, FileConsumer>();
	for (const w of writes) {
		const consumer = consumers.find((c) => {
			const strength = match(w, c);
			if (strength === 0) return false;
			if (strength === 1 && writes.some((w2) => match(w2, c) === 2) && !editsSentFile(w, c)) return false;
			return !replacedBefore(w, c, (w2) => match(w2, c) >= strength);
		});
		if (consumer) links.set(w, consumer);
	}
	// A consumer that no write matches reads a file an earlier call wrote under a
	// variable: `B=$(mktemp)` names a path the transcript never shows. A later
	// call that names the variable reads the latest unsent draft under it. A
	// call that names a path, or another variable, reads a draft only when a
	// call that names the draft's variable printed the path's random part: the
	// last segment before the draft's file name, such as `tmp.AbC123`.
	// The draft must be what the consumer reads: a JSON payload for a tool call, prose otherwise.
	const readsAs = (w: FileWrite, c: FileConsumer): boolean => (c.reader.as === "json" ? parseJsonObject(w.text) !== null : isProseLike(w.text));
	const shellCalls = stream.invocations.flatMap((inv, ordinal) => {
		const command = shellNames.has(inv.name.toLowerCase()) ? inv.args["command"] : null;
		const result = inv.outcome ? rows.get(inv.outcome.messageId)?.row.content_text : null;
		return typeof command === "string" ? [{ ordinal, command, result: typeof result === "string" ? result : "" }] : [];
	});
	/** Whether a command binds a variable to a new temp file, which makes the next file under that name another file. */
	const bindsTemp = (command: string, name: string): boolean => new RegExp(`(?:^|[\\s;&|(])(?:export\\s+|local\\s+)?${name}=["']?\\$\\(\\s*mktemp\\b`, "m").test(command);
	// A write to the same variable is the same file when it shares the call, or when it did not bind the variable again.
	const sameTemp = (earlier: FileWrite, later: FileWrite): boolean => later.inv === earlier.inv || !later.fresh;
	/** Whether a call that names the draft's variable, while the variable held that file, printed the random part of the path the consumer sends. */
	const printed = (w: FileWrite, c: FileConsumer): boolean => {
		const v = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(.*)$/.exec(w.key);
		if (v === null || !c.key.endsWith(v[2]!) || c.key.length === v[2]!.length) return false;
		const name = v[1]!;
		const before = c.key.slice(0, c.key.length - v[2]!.length).replace(/\/+$/, "");
		const prefix = before.slice(before.lastIndexOf("/") + 1);
		if (prefix === "" || prefix.includes("$")) return false;
		const names = new RegExp(`\\$\\{?${name}\\b`);
		const bound = shellCalls.filter((s) => bindsTemp(s.command, name)).map((s) => s.ordinal);
		const start = Math.max(-1, ...bound.filter((o) => o <= w.ordinal));
		const end = Math.min(c.ordinal, ...bound.filter((o) => o > w.ordinal));
		return shellCalls.some((s) => s.ordinal >= start && s.ordinal < end && names.test(s.command) && s.result.includes(prefix));
	};
	for (const c of consumers) {
		if (writes.some((w) => after(w, c) && sameFile(w, c))) continue;
		const unsent = (w: FileWrite): boolean => !links.has(w) && w.ordinal < c.ordinal && isVariableKey(w.key) && !replacedBefore(w, c, (w2) => w2.key === w.key && sameTemp(w, w2));
		const drafts = writes.filter((w) => unsent(w) && readsAs(w, c));
		// A later call that names the variable reads the draft under it; any other reads a draft a call printed its path for.
		const anchor = drafts.filter((w) => w.key === c.key || printed(w, c)).pop();
		if (anchor === undefined) continue;
		// The file holds the write that started it and every later append to it, so each of those passages is sent.
		const same = writes.filter((w) => unsent(w) && w.key === anchor.key);
		let lo = same.indexOf(anchor);
		while (lo > 0 && !same[lo]!.overwrites && sameTemp(same[lo - 1]!, same[lo]!)) lo--;
		let hi = same.indexOf(anchor);
		while (hi + 1 < same.length && sameTemp(same[hi]!, same[hi + 1]!)) hi++;
		for (const w of same.slice(lo, hi + 1)) links.set(w, c);
	}
	// A full write that edits change before the send reaches the reader with
	// those edits applied; each edit still records its own passage.
	const asSent = (w: FileWrite, c: FileConsumer): string => {
		if (!w.overwrites) return w.text;
		let text = w.text;
		for (const e of writes) {
			if (e === w || e.overwrites || e.replaces === null || !after(w, e) || !feeds(e, c)) continue;
			const at = text.indexOf(e.replaces);
			if (at >= 0) text = text.slice(0, at) + e.text + text.slice(at + e.replaces.length);
		}
		return text;
	};
	for (const w of writes) {
		const consumer = links.get(w);
		if (consumer) {
			const sentText = asSent(w, consumer);
			if (consumer.reader.as === "text") {
				const r = consumer.reader;
				// A substitution drops the file's trailing newlines, and the value may hold text around it.
				const raw = r.around ? r.around.before + sentText.replace(/\n+$/, "") + r.around.after : sentText;
				drafts.push({ inv: w.inv, kind: r.kind, audience: r.audience, via: w.via, field: r.field, path: w.path, format: r.format, raw, replaces: w.replaces, consumer: consumer.inv });
			} else {
				const payload = parseJsonObject(sentText);
				if (!payload) continue;
				for (const t of consumer.reader.read(payload)) {
					drafts.push({ inv: w.inv, kind: t.kind, audience: t.audience, via: w.via, field: t.field, path: w.path, format: t.format, raw: t.value, replaces: null, consumer: consumer.inv });
				}
			}
			continue;
		}
		const ext = extensionOf(w.path);
		const proseFile = ext !== null && config.proseExtensions.includes(ext);
		// A heredoc sent to a temporary file that nothing read is a draft the
		// model wrote and did not send, when it reads as prose.
		const unsentDraft = !proseFile && w.via === "heredoc" && (ext === null || isVariableKey(w.key)) && isProseLike(w.text);
		if (!proseFile && !unsentDraft) continue;
		const format = formatOfPath(w.path, config.htmlExtensions);
		drafts.push({ inv: w.inv, kind: "document", audience: "person", via: w.via, field: w.field, path: w.path, format, raw: w.text, replaces: w.replaces, consumer: null });
	}

	// Records come out in the order the calls were made, and in each call's own order.
	const ordinalOf = new Map(stream.invocations.map((inv, i) => [inv, i]));
	drafts.sort((a, b) => (ordinalOf.get(a.inv) ?? 0) - (ordinalOf.get(b.inv) ?? 0));

	const perCall = new Map<ToolInvocation, number>();
	const out: WritingText[] = [];
	for (const d of drafts) {
		if (d.audience === "agent" && !config.includeAgentAudience) continue;
		const format: TextFormat = d.format === "markdown" && looksLikeHtml(d.raw) ? "html" : d.format;
		const prose = readerText(d.raw, format);
		if (prose.text === "") continue;
		const n = perCall.get(d.inv) ?? 0;
		perCall.set(d.inv, n + 1);
		const truncated = prose.text.length > config.maxTextChars;
		const text = truncated ? prose.text.slice(0, config.maxTextChars) : prose.text;
		const at = rows.get(d.inv.messageId);
		const outcome = d.inv.outcome === null ? "unanswered" : d.inv.outcome.isError ? "error" : "ok";
		const replaces = d.replaces === null ? null : readerText(d.replaces, format).text;
		out.push({
			text_id: shortHash(`writing-turns|${sessionId}|${d.inv.callId || `${d.inv.messageId}#${ordinalOf.get(d.inv) ?? 0}`}|${n}`),
			session_id: sessionId,
			message_id: d.inv.messageId,
			message_index: at?.index ?? -1,
			call_id: d.inv.callId,
			tool: d.inv.name,
			timestamp: at?.row.timestamp ?? null,
			model: at?.row.model ?? null,
			kind: d.kind,
			audience: d.audience,
			via: d.via,
			field: d.field,
			path: d.path,
			doc_role: d.kind === "document" && d.path !== null ? docRole(d.path) : null,
			format,
			consumed_by_call_id: d.consumer ? d.consumer.callId || d.consumer.messageId : null,
			outcome,
			text,
			replaces: replaces === "" ? null : replaces,
			raw_chars: d.raw.length,
			code_blocks: prose.codeBlocks,
			truncated,
			text_hash: shortHash(text),
		});
	}
	return out;
}
