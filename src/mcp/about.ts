/**
 * What `prospect mcp` says about itself. Kept apart from the server so the CLI
 * can print its usage line and help without loading the MCP SDK.
 */

/** One line for the CLI usage listing. The first sentence is what `prospect` prints. */
export const MCP_SUMMARY = "Serve session search to agents over MCP (stdio).";

/** The FTS5 syntax every search tool takes, written for an agent that has never seen it. */
export const QUERY_SYNTAX =
	"The query is SQLite FTS5 MATCH syntax: plain terms are ANDed (every term must appear), " +
	'"quoted phrases" match in order, a trailing * is a prefix (webhook*), OR / NOT / AND combine terms ' +
	"(retry OR backoff, webhook NOT stripe), NEAR(a b, 5) matches terms within 5 tokens, " +
	"and column:term limits a term to content_text or content_thinking (the assistant's reasoning). " +
	"Words match whole, with no stemming, so use prefix* for word endings and OR between synonyms. " +
	"When an AND query returns nothing, retry with OR between its terms before concluding the corpus lacks it.";

/** The full help text for `prospect help mcp`. */
export const MCP_HELP =
	"Usage: prospect mcp\n\n" +
	`${MCP_SUMMARY} Reads the prospector database read-only (PROSPECTOR_DB_PATH or the configured dbPath) ` +
	"and writes nothing. Stdout carries only protocol frames; messages go to stderr. " +
	"The server stops when stdin closes.\n\n" +
	"Tools:\n" +
	"  search_sessions          Rank sessions for a keyword query. Call this first.\n" +
	"  search_session_messages  Rank the matching messages inside one session returned by search_sessions.\n" +
	"  session_keywords         List the keywords that most set one session apart, from a session id.\n\n" +
	`${QUERY_SYNTAX}\n\n` +
	'Client configuration: {"mcpServers":{"prospect":{"command":"prospect","args":["mcp"]}}}';
