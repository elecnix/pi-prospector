/**
 * writing-turns — each text a model wrote for a reader through a tool, with the
 * text itself.
 *
 * Other analyzers measure what a session cost or where it went wrong. This one
 * collects what a session left behind for someone to read: pull request bodies
 * and comments, commit messages, tickets, cards, Slack replies, documents, and
 * the messages agents send each other. A later step can then study the English
 * a model writes when nobody is in the conversation to correct it.
 *
 * One node per text, anchored to the assistant message whose call wrote it. A
 * text's id is its session, its call and its place among the call's texts, and
 * the node's source set carries a hash of everything recorded about it, so a
 * re-sync that adds the call's result, or a later command that sends a draft
 * file to a reader, yields a node that revises the earlier one. Detection rules
 * are in `detect.ts`, `read-shell.ts` and `tools.ts`; **this analyzer proposes
 * nothing**.
 *
 * The `corpus` output writes the texts as JSON lines, one per text, for the
 * steps that read the corpus.
 */

import type {
	Analyzer,
	AnalyzerDef,
	AnalyzerOutput,
	AnalyzerOutputContext,
	AnalyzerPlanContext,
	AnalyzerRunContext,
	AnalyzerVersion,
	AnalysisResult,
	AnalysisUnit,
	OutputArtifact,
	PromptVersion,
	SourceRef,
} from "../../types.js";
import { Check } from "typebox/value";
import { computeConfigHash, shortHash } from "../../input-hash.js";
import { EDGE_KINDS, REF_KINDS } from "../../edge-kinds.js";
import { DEFAULT_WRITING_TURNS_CONFIG, type WritingTurnsConfig } from "./config.js";
import { findWritingTexts, WritingText } from "./detect.js";

export { WritingText } from "./detect.js";

export const WRITING_TURNS_DEF: AnalyzerDef = {
	id: "writing-turns",
	label: "Writing Turns (deterministic)",
	description:
		"Finds each tool call in which the model wrote text for a reader and records the text: a pull request body, title, comment or review, a commit message, an issue, a ticket, a card, a Slack reply, a question, a plan, a document, or a message to another agent. Reads tool arguments, shell commands (flags, heredocs, and files a later command sends) and file writes. Keeps each text as its reader sees it, code blocks included. One message-anchored metric node per text; the `corpus` output writes them as JSON lines. Deterministic, no LLM; it proposes nothing.",
	anchorSpan: "full_session",
	dependencies: [],
	outputSchema: WritingText,
};

export const WRITING_TURNS_VERSION: AnalyzerVersion = {
	analyzerId: WRITING_TURNS_DEF.id,
	// 1.0: tool arguments, gh/git/mcporter shell commands, heredocs, and body files.
	major: 1,
	minor: 0,
	implementationKind: "deterministic",
	codeRef: "src/analyze/analyzers/writing-turns/index.ts",
};

function resolveConfig(raw: unknown): WritingTurnsConfig {
	return { ...DEFAULT_WRITING_TURNS_CONFIG, ...((raw as Partial<WritingTurnsConfig> | null | undefined) ?? {}) };
}

/** The options the corpus output reads, checked before any node is read. */
function corpusFilter(options: Record<string, string>): (t: WritingText) => boolean {
	const day = /^\d{4}-\d{2}-\d{2}$/;
	const since = options["since"]?.trim();
	const until = options["until"]?.trim();
	for (const [name, value] of [["since", since], ["until", until]] as const) {
		if (value !== undefined && !day.test(value)) throw new Error(`${name} must be YYYY-MM-DD, got '${value}'`);
	}
	const audience = (options["audience"] ?? "all").trim();
	if (audience !== "all" && audience !== "person" && audience !== "agent") {
		throw new Error(`audience must be 'person', 'agent' or 'all', got '${audience}'`);
	}
	const kinds = options["kind"] ? new Set(options["kind"].split(",").map((k) => k.trim()).filter(Boolean)) : null;
	return (t) => {
		// A text with no timestamp has no day, so a dated read leaves it out.
		if ((since !== undefined || until !== undefined) && t.timestamp === null) return false;
		const at = t.timestamp ?? "";
		if (since !== undefined && at < since) return false;
		// `until` names the last day included.
		if (until !== undefined && at.slice(0, 10) > until) return false;
		if (audience !== "all" && t.audience !== audience) return false;
		if (kinds && !kinds.has(t.kind)) return false;
		return true;
	};
}

const corpusOutput: AnalyzerOutput = {
	def: {
		id: "corpus",
		label: "Writing corpus (JSON lines)",
		description:
			"One JSON line per text a model wrote for a reader, oldest first. Options: `since` and `until` (`YYYY-MM-DD`, by the text's timestamp, `until` included; either one leaves out a text with no timestamp), `audience` (`person`, `agent` or `all`, default `all`), `kind` (a comma-separated list of kinds), `distinct` (default `true`: drops a text whose session already holds the same text earlier, such as a message an agent repeats; `false` keeps every repeat). The lines hold the texts themselves, so write them somewhere private.",
	},
	render: async (ctx: AnalyzerOutputContext): Promise<OutputArtifact[]> => {
		const keep = corpusFilter(ctx.options);
		const distinctOption = (ctx.options["distinct"] ?? "true").trim();
		if (distinctOption !== "true" && distinctOption !== "false") throw new Error(`distinct must be 'true' or 'false', got '${distinctOption}'`);
		const distinct = distinctOption === "true";
		// A text whose evidence changed has a newer node under the same text id:
		// keep the newest one per text, and of two made at once the larger id.
		const newest = new Map<string, { created: string; id: string; text: WritingText }>();
		for (const node of await ctx.ownNodes) {
			// A unit whose analysis failed leaves an error node, which holds no text.
			if (node.node_kind === "error") continue;
			const parsed: unknown = JSON.parse(node.content_json);
			if (!Check(WritingText, parsed)) continue;
			const text = parsed;
			const held = newest.get(text.text_id);
			if (!held || node.created_at > held.created || (node.created_at === held.created && node.id > held.id)) {
				newest.set(text.text_id, { created: node.created_at, id: node.id, text });
			}
		}
		const texts = [...newest.values()]
			.map((e) => e.text)
			.filter(keep)
			.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? "") || a.session_id.localeCompare(b.session_id) || a.message_index - b.message_index);
		const seen = new Set<string>();
		const lines: string[] = [];
		for (const t of texts) {
			const key = `${t.session_id}|${t.text_hash}`;
			if (distinct && seen.has(key)) continue;
			seen.add(key);
			lines.push(JSON.stringify(t));
		}
		const people = texts.filter((t) => t.audience === "person").length;
		return [
			{
				filename: "writing-turns.jsonl",
				mediaType: "application/x-ndjson",
				content: lines.length > 0 ? `${lines.join("\n")}\n` : "",
				summary: `${lines.length} text(s), ${people} written for a person before repeats were dropped`,
			},
		];
	},
};

export const writingTurnsAnalyzer: Analyzer = {
	subjectOfNode: (content) => {
		const id = content["text_id"];
		return typeof id === "string" ? id : undefined;
	},
	def: WRITING_TURNS_DEF,
	version: WRITING_TURNS_VERSION,
	prompts: {} as Record<string, PromptVersion>,
	outputs: [corpusOutput],
	defaultConfig: {
		id: "",
		analyzerId: WRITING_TURNS_DEF.id,
		configHash: computeConfigHash(DEFAULT_WRITING_TURNS_CONFIG),
		configJson: DEFAULT_WRITING_TURNS_CONFIG as unknown as Record<string, unknown>,
		label: "default",
	},

	plan(ctx: AnalyzerPlanContext): AnalysisUnit[] {
		if (ctx.messages.length === 0) return [];
		// The plan context carries the config values themselves, not the config row.
		const config = resolveConfig(ctx.config);
		// One unit per text, so a session that writes another text adds a node and
		// leaves the nodes of its earlier texts alone.
		return findWritingTexts(ctx.sessionId, ctx.messages, config).map((text) => {
			const evidence = shortHash(JSON.stringify(text));
			const sources: SourceRef[] = [{ kind: "message", id: `${text.message_id}#text=${text.text_id}@${evidence}` }];
			return {
				sources,
				sourceSetHash: shortHash(`writing-turns(${ctx.sessionId}|${text.text_id}|${evidence})`),
				anchorKind: "message" as const,
				anchorRef: text.message_id,
				subject: text.text_id,
				meta: { text_id: text.text_id, evidence } as unknown as Record<string, unknown>,
			};
		});
	},

	async analyze(unit: AnalysisUnit, ctx: AnalyzerRunContext): Promise<AnalysisResult> {
		const config = resolveConfig(ctx.config.configJson);
		const messages = await ctx.getSessionMessages(ctx.sessionId);
		const textId = unit.meta?.["text_id"] as string | undefined;
		const evidence = unit.meta?.["evidence"] as string | undefined;
		const text = findWritingTexts(ctx.sessionId, messages, config).find(
			(t) => t.text_id === textId && (evidence === undefined || shortHash(JSON.stringify(t)) === evidence),
		);
		if (!text) {
			throw new Error(`writing-turns unit planned but its text is no longer in the transcript (session ${ctx.sessionId}, text ${textId ?? "unknown"})`);
		}
		return {
			nodeKind: "metric",
			contentJson: text as unknown as Record<string, unknown>,
			anchorKind: "message",
			anchorRef: text.message_id,
			edges: [
				{ toRefKind: REF_KINDS.MESSAGE, toRefId: text.message_id, edgeKind: EDGE_KINDS.ANCHORS, ordinal: 0 },
				{ toRefKind: REF_KINDS.SESSION, toRefId: ctx.sessionId, edgeKind: EDGE_KINDS.ANCHORS, ordinal: 1 },
			],
		};
	},
};
