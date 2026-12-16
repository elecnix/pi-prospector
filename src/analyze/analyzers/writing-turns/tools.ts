/**
 * The tools whose arguments carry text for a reader, and which arguments.
 *
 * A tool call names its tool in whatever form its host gives it: an MCP tool
 * arrives as `mcp__<server>__<tool>` in Claude Code, often with a plugin
 * prefix in the server part, and under its bare name in Pi. A tool is matched
 * on its bare name, the part after the last `__`, and on the server when two
 * servers share a bare name (`create_issue` on a forge and on a tracker). The
 * same table reads an MCP call made through `mcporter call <server>.<tool>`.
 *
 * Only the prose arguments are read. An id, a state, a priority or a tag is
 * no text a person reads as the model's writing.
 */

import { Type, type Static } from "typebox";
import type { TextFormat } from "./extract.js";

export const WritingKind = Type.Union([
	Type.Literal("pr_title"),
	Type.Literal("pr_body"),
	Type.Literal("pr_comment"),
	Type.Literal("pr_review"),
	Type.Literal("issue_title"),
	Type.Literal("issue_body"),
	Type.Literal("issue_comment"),
	Type.Literal("release_title"),
	Type.Literal("release_notes"),
	Type.Literal("commit_message"),
	Type.Literal("ticket_title"),
	Type.Literal("ticket_body"),
	Type.Literal("ticket_comment"),
	Type.Literal("card"),
	Type.Literal("card_feedback"),
	Type.Literal("slack_message"),
	Type.Literal("question"),
	Type.Literal("plan"),
	Type.Literal("notification"),
	Type.Literal("document"),
	Type.Literal("agent_knowledge"),
	Type.Literal("agent_message"),
	Type.Literal("agent_brief"),
]);
export type WritingKind = Static<typeof WritingKind>;

export const Audience = Type.Union([Type.Literal("person"), Type.Literal("agent")]);
export type Audience = Static<typeof Audience>;

/** One prose argument found in a call: where it sat, what kind of text it is, and the text. */
export const ToolText = Type.Object({
	/** The argument's path in the call, such as `text`, `options[1].description` or `edits[0].new`. */
	field: Type.String(),
	kind: WritingKind,
	audience: Audience,
	format: Type.Union([Type.Literal("markdown"), Type.Literal("html"), Type.Literal("plain")]),
	value: Type.String(),
});
export type ToolText = Static<typeof ToolText>;

type FieldSpec = { path: string; kind: WritingKind; format?: TextFormat };
type ToolSpec = {
	/** Bare tool names, lower case. */
	tools: readonly string[];
	/** When set, the server part (or full name) must match. */
	server?: RegExp;
	audience: Audience;
	fields: readonly FieldSpec[];
	/** When set, the call carries text only if this holds of its arguments. */
	when?: (args: Record<string, unknown>) => boolean;
};

const LINEAR = /linear/i;
const GITHUB = /github/i;
const SLACK = /slack/i;

const TOOL_SPECS: readonly ToolSpec[] = [
	{
		tools: ["card_post"],
		audience: "person",
		fields: [
			{ path: "title", kind: "card", format: "plain" },
			{ path: "text", kind: "card" },
			{ path: "recommendation", kind: "card" },
			{ path: "question", kind: "card" },
			{ path: "options[].label", kind: "card", format: "plain" },
			{ path: "options[].description", kind: "card" },
			{ path: "questions[].question", kind: "card" },
			{ path: "questions[].text", kind: "card" },
			{ path: "html", kind: "card", format: "html" },
		],
	},
	{
		tools: ["card_patch"],
		audience: "person",
		fields: [
			{ path: "title", kind: "card", format: "plain" },
			{ path: "text", kind: "card" },
			{ path: "recommendation", kind: "card" },
			{ path: "new", kind: "card" },
			{ path: "new_string", kind: "card" },
			{ path: "edits[].new", kind: "card" },
			{ path: "edits[].new_string", kind: "card" },
		],
	},
	{ tools: ["card_close"], audience: "person", fields: [{ path: "note", kind: "card" }, { path: "reason", kind: "card" }, { path: "comment", kind: "card" }] },
	{
		tools: ["card_triage_feedback"],
		audience: "agent",
		fields: [{ path: "comment", kind: "card_feedback" }, { path: "feedback", kind: "card_feedback" }, { path: "note", kind: "card_feedback" }],
	},
	// Names only Slack uses need no server; the generic ones do.
	{ tools: ["slack_send_message", "chat_postmessage"], audience: "person", fields: [{ path: "text", kind: "slack_message" }] },
	{ tools: ["reply", "post_message", "send_message"], server: SLACK, audience: "person", fields: [{ path: "text", kind: "slack_message" }] },
	{
		tools: ["save_issue", "create_issue", "update_issue"],
		server: LINEAR,
		audience: "person",
		fields: [
			{ path: "title", kind: "ticket_title", format: "plain" },
			{ path: "description", kind: "ticket_body" },
		],
	},
	{
		tools: ["save_comment", "create_comment", "add_comment", "comment_create"],
		server: LINEAR,
		audience: "person",
		fields: [{ path: "body", kind: "ticket_comment" }],
	},
	{
		tools: ["linear_issue"],
		audience: "person",
		when: (args) => typeof args["action"] !== "string" || /^(create|update|save)$/i.test(args["action"]),
		fields: [
			{ path: "title", kind: "ticket_title", format: "plain" },
			{ path: "description", kind: "ticket_body" },
		],
	},
	{ tools: ["linear_comment"], audience: "person", fields: [{ path: "body", kind: "ticket_comment" }] },
	{
		tools: ["create_pull_request", "update_pull_request"],
		server: GITHUB,
		audience: "person",
		fields: [
			{ path: "title", kind: "pr_title", format: "plain" },
			{ path: "body", kind: "pr_body" },
		],
	},
	{
		tools: ["create_issue", "update_issue"],
		server: GITHUB,
		audience: "person",
		fields: [
			{ path: "title", kind: "issue_title", format: "plain" },
			{ path: "body", kind: "issue_body" },
		],
	},
	{ tools: ["add_issue_comment"], server: GITHUB, audience: "person", fields: [{ path: "body", kind: "issue_comment" }] },
	{
		tools: ["create_pull_request_review", "create_and_submit_pull_request_review", "submit_pending_pull_request_review"],
		server: GITHUB,
		audience: "person",
		fields: [{ path: "body", kind: "pr_review" }],
	},
	{
		tools: ["add_comment_to_pending_review", "add_pull_request_review_comment", "reply_to_pull_request_comment"],
		server: GITHUB,
		audience: "person",
		fields: [{ path: "body", kind: "pr_comment" }],
	},
	{
		tools: ["askuserquestion"],
		audience: "person",
		fields: [
			{ path: "questions[].question", kind: "question" },
			{ path: "questions[].options[].label", kind: "question", format: "plain" },
			{ path: "questions[].options[].description", kind: "question" },
		],
	},
	{ tools: ["exitplanmode"], audience: "person", fields: [{ path: "plan", kind: "plan" }] },
	{ tools: ["pushnotification"], audience: "person", fields: [{ path: "title", kind: "notification", format: "plain" }, { path: "message", kind: "notification" }, { path: "body", kind: "notification" }] },
	{
		tools: ["craft_write", "craft_write_and_show"],
		audience: "person",
		fields: [{ path: "content", kind: "document" }, { path: "markdown", kind: "document" }, { path: "text", kind: "document" }],
	},
	{ tools: ["publish_version"], audience: "person", fields: [{ path: "content", kind: "document", format: "html" }] },
	{ tools: ["edit_version"], audience: "person", fields: [{ path: "edits[].new_text", kind: "document", format: "html" }] },
	{
		tools: ["agent_patch"],
		audience: "person",
		fields: [
			{ path: "knowledge.worked_on", kind: "agent_knowledge" },
			{ path: "knowledge.can_answer", kind: "agent_knowledge" },
			{ path: "knowledge.would_reread", kind: "agent_knowledge" },
			{ path: "knowledge.do_not_resume", kind: "agent_knowledge" },
		],
	},
	{ tools: ["parent_report"], audience: "agent", fields: [{ path: "text", kind: "agent_message" }] },
	{ tools: ["agent_send", "peer_send"], audience: "agent", fields: [{ path: "text", kind: "agent_message" }, { path: "message", kind: "agent_message" }] },
	{ tools: ["sendmessage"], audience: "agent", fields: [{ path: "message", kind: "agent_message" }] },
	{ tools: ["agent_spawn"], audience: "agent", fields: [{ path: "prompt", kind: "agent_brief" }, { path: "task", kind: "agent_brief" }] },
	{ tools: ["agent", "task"], audience: "agent", fields: [{ path: "prompt", kind: "agent_brief" }] },
	{ tools: ["subagent"], audience: "agent", fields: [{ path: "task", kind: "agent_brief" }, { path: "tasks[].task", kind: "agent_brief" }, { path: "chain[].task", kind: "agent_brief" }] },
];

/** A tool name taken apart: the bare tool name, lower case, and the server part when the name has one. */
export function toolNameParts(name: string): { tool: string; server: string } {
	const cut = name.lastIndexOf("__");
	if (cut < 0) return { tool: name.toLowerCase(), server: "" };
	return { tool: name.slice(cut + 2).toLowerCase(), server: name.slice(0, cut) };
}

/** Every value at a field path such as `questions[].options[].label`, with the concrete path of each. */
function valuesAt(root: unknown, path: string): Array<{ path: string; value: unknown }> {
	let current: Array<{ path: string; value: unknown }> = [{ path: "", value: root }];
	for (const segment of path.split(".")) {
		const isArray = segment.endsWith("[]");
		const key = isArray ? segment.slice(0, -2) : segment;
		const next: Array<{ path: string; value: unknown }> = [];
		for (const { path: at, value } of current) {
			if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
			const child = (value as Record<string, unknown>)[key];
			const childPath = at ? `${at}.${key}` : key;
			if (isArray) {
				if (!Array.isArray(child)) continue;
				child.forEach((item, i) => next.push({ path: `${childPath}[${i}]`, value: item }));
			} else if (child !== undefined) next.push({ path: childPath, value: child });
		}
		current = next;
	}
	return current;
}

/**
 * The prose arguments of one tool call.
 *
 * `server` is the server part of the tool's name, or the server an `mcporter`
 * call named. An empty server matches only the specs that need none.
 */
export function toolTexts(tool: string, server: string, args: Record<string, unknown>): ToolText[] {
	const bare = tool.toLowerCase();
	const texts: ToolText[] = [];
	for (const spec of TOOL_SPECS) {
		if (!spec.tools.includes(bare)) continue;
		if (spec.server && !spec.server.test(server)) continue;
		if (spec.when && !spec.when(args)) continue;
		for (const field of spec.fields) {
			for (const { path, value } of valuesAt(args, field.path)) {
				if (typeof value !== "string" || value.trim() === "") continue;
				texts.push({ field: path, kind: field.kind, audience: spec.audience, format: field.format ?? "markdown", value });
			}
		}
		// One spec per tool: the first that matches decides what the call is.
		break;
	}
	return texts;
}
