/**
 * The session-search tools an agent calls over MCP, independent of any
 * transport: the tool definitions (name, description, TypeBox input schema)
 * and `callSessionSearchTool`, which validates arguments, runs the query and
 * shapes the answer. A failure is a tool error carrying the user-facing
 * message, never an empty success: an empty result reads as "the corpus does
 * not contain this", which is a different claim.
 */

import { Type, type Static, type TSchema } from "typebox";
import { Check, Errors } from "typebox/value";
import type { AsyncDatabase } from "../db/async-db.js";
import { searchSessions, searchWithinSession, MAX_SESSION_SEARCH_LIMIT, SESSION_SCORE_MESSAGES } from "../db/search-queries.js";
import { sessionKeywords } from "../db/keyword-queries.js";
import { DEFAULT_KEYWORDS, MAX_KEYWORDS } from "../keywords/score.js";
import { HARNESS_SOURCES } from "../harness.js";
import { QUERY_SYNTAX } from "./about.js";

const Query = Type.String({ minLength: 1, description: "FTS5 MATCH query. See the tool description for the syntax." });
const Limit = Type.Integer({ minimum: 1, maximum: MAX_SESSION_SEARCH_LIMIT, description: `Most rows to return (default 10, at most ${MAX_SESSION_SEARCH_LIMIT}).` });

export const SearchSessionsArgs = Type.Object(
	{
		query: Query,
		limit: Type.Optional(Limit),
		source: Type.Optional(Type.Union(HARNESS_SOURCES.map((s) => Type.Literal(s)), { description: "Only sessions written by this coding harness." })),
		project: Type.Optional(Type.String({ description: "Only sessions of this project (exact name)." })),
	},
	{ additionalProperties: false },
);
export type SearchSessionsArgs = Static<typeof SearchSessionsArgs>;

export const SearchSessionMessagesArgs = Type.Object(
	{
		session_id: Type.String({ minLength: 1, description: "A session_id from a search_sessions result." }),
		query: Query,
		limit: Type.Optional(Limit),
	},
	{ additionalProperties: false },
);
export type SearchSessionMessagesArgs = Static<typeof SearchSessionMessagesArgs>;

export const SessionKeywordsArgs = Type.Object(
	{
		session_id: Type.String({ minLength: 1, description: "A session_id from a search_sessions result." }),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_KEYWORDS, description: `Most keywords to return (default ${DEFAULT_KEYWORDS}, at most ${MAX_KEYWORDS}).` })),
	},
	{ additionalProperties: false },
);
export type SessionKeywordsArgs = Static<typeof SessionKeywordsArgs>;

export const ToolDefinition = Type.Object({
	name: Type.String(),
	description: Type.String(),
	inputSchema: Type.Unsafe<Record<string, unknown> & { type: "object" }>(Type.Object({})),
});
export type ToolDefinition = Static<typeof ToolDefinition>;

/** A TypeBox schema as the plain JSON Schema object MCP carries (TypeBox keeps its kind on symbol keys). */
function jsonSchema(schema: TSchema): ToolDefinition["inputSchema"] {
	return JSON.parse(JSON.stringify(schema)) as ToolDefinition["inputSchema"];
}

export const SESSION_SEARCH_TOOLS: readonly ToolDefinition[] = [
	{
		name: "search_sessions",
		description:
			"Find the coding-agent sessions most relevant to a keyword query, best first. Call this first, then call " +
			"search_session_messages with a returned session_id to see the matching messages inside it. " +
			`A session's score is the sum of its best ${SESSION_SCORE_MESSAGES} message scores (higher is better), so a session ` +
			"cannot win by length alone. Each result has the session id, source harness, project, name, start time, message count, " +
			"the number of matching messages, and a snippet of its best message with matches wrapped in ⟦ ⟧. " +
			`${QUERY_SYNTAX} \`candidates_truncated: true\` means the query matched very many messages and only the best were scored: narrow it.`,
		inputSchema: jsonSchema(SearchSessionsArgs),
	},
	{
		name: "search_session_messages",
		description:
			"Find the messages inside one session that best match a keyword query, best first. Take session_id from a " +
			"search_sessions result. Each match has the message id, role, timestamp, which field matched, and a snippet with " +
			`matches wrapped in ⟦ ⟧. An unknown session_id is an error. ${QUERY_SYNTAX}`,
		inputSchema: jsonSchema(SearchSessionMessagesArgs),
	},
	{
		name: "session_keywords",
		description:
			"List the keywords that most set one session apart, best first: terms it uses often that few other sessions use. " +
			"Take session_id from a search_sessions result, then read the keywords to see what the session is about, or to " +
			"pick terms for a sharper search_session_messages query. Each keyword has its term, a score (higher is more distinctive), " +
			"tf (how many times this session uses it) and sdf (how many sessions use it, this one included). " +
			"A term every session uses ranks last. Ranked against every session in the index as it stands now, so the same " +
			"session's keywords move as new sessions are synced. Reads user and assistant text, and drops function words " +
			"in English and French. An unknown session_id is an error, and a session with no text yet returns an empty list.",
		inputSchema: jsonSchema(SessionKeywordsArgs),
	},
];

export const ToolOutcome = Type.Object({
	content: Type.Array(Type.Object({ type: Type.Literal("text"), text: Type.String() })),
	structuredContent: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	isError: Type.Optional(Type.Boolean()),
});
export type ToolOutcome = Static<typeof ToolOutcome>;

function failure(message: string): ToolOutcome {
	return { content: [{ type: "text", text: message }], isError: true };
}

function success(result: Record<string, unknown>): ToolOutcome {
	return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
}

/** `invalid arguments: path: message` for the first few schema violations. */
function argumentProblems(schema: TSchema, args: unknown): string {
	const problems = [...Errors(schema, args)].slice(0, 3).map((e) => `${e.instancePath || "/"} ${e.message}`);
	return `invalid arguments: ${problems.join("; ")}`;
}

/** Run one tool call against the database. Never throws: every failure is a tool error. */
export async function callSessionSearchTool(db: AsyncDatabase, name: string, args: unknown): Promise<ToolOutcome> {
	try {
		switch (name) {
			case "search_sessions": {
				if (!Check(SearchSessionsArgs, args)) return failure(argumentProblems(SearchSessionsArgs, args));
				return success(await searchSessions(db, args.query, { limit: args.limit, source: args.source, project: args.project }));
			}
			case "search_session_messages": {
				if (!Check(SearchSessionMessagesArgs, args)) return failure(argumentProblems(SearchSessionMessagesArgs, args));
				return success(await searchWithinSession(db, args.session_id, args.query, { limit: args.limit }));
			}
			case "session_keywords": {
				if (!Check(SessionKeywordsArgs, args)) return failure(argumentProblems(SessionKeywordsArgs, args));
				return success(await sessionKeywords(db, args.session_id, args.limit));
			}
			default:
				return failure(`unknown tool '${name}' (tools: ${SESSION_SEARCH_TOOLS.map((t) => t.name).join(", ")})`);
		}
	} catch (err) {
		return failure(err instanceof Error ? err.message : String(err));
	}
}
