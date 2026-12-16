/**
 * Synthetic Pi session fixtures whose shapes are measured and whose content is invented.
 *
 * The builder here mirrors a session file that lost its header line. Pi writes a session's
 * header first, as the first line of the file, and every line after it is an entry. A file
 * can still lose that line, and what stays reads as an ordinary session with its first line
 * missing: an extension's notification, then the turns. The ids are eight hex characters
 * and the entries carry the fields pi writes. Nothing here is copied from a real session.
 */

/** The name pi gives the session file of this fixture: the start time and the session id. */
export const HEADERLESS_PI_FILE = "2026-03-12T09-41-07-318Z_7a3c9e51-0d24-4b6f-8e1a-2c5d7f9b0c3d.jsonl";

/** The session id pi wrote into that file name. */
export const HEADERLESS_PI_SESSION = "7a3c9e51-0d24-4b6f-8e1a-2c5d7f9b0c3d";

/** The start time pi wrote into that file name, as the missing header carried it. */
export const HEADERLESS_PI_STARTED_AT = "2026-03-12T09:41:07.318Z";

/**
 * The lines of the headerless session, each a JSON record. The first line is an
 * extension's notification, which pi files under the user role's turn-starting entries.
 * The roles follow, in the order of the lines.
 */
export function headerlessPiSessionLines(): string[] {
	const usage = { input: 812, output: 46, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 858, cost: { input: 0.002, output: 0.0009, cacheRead: 0, cacheWrite: 0, total: 0.0029 } };
	const call = "call_5f1c9a7e3b2d4860a1c7e9f2d4b68135";
	return [
		JSON.stringify({
			type: "custom_message",
			customType: "task-notice",
			content: "Background build finished.",
			display: false,
			details: { concise: "build ok" },
			id: "a1c3e5f7",
			parentId: "b2d4f6a8",
			timestamp: "2026-03-12T10:02:11.402Z",
		}),
		JSON.stringify({ type: "message", id: "c3e5f7a9", parentId: "a1c3e5f7", timestamp: "2026-03-12T10:02:15.118Z", message: { role: "user", content: [{ type: "text", text: "Run the unit tests for the parser module." }], timestamp: 1773297735118 } }),
		JSON.stringify({
			type: "message",
			id: "e5f7a9c1",
			parentId: "c3e5f7a9",
			timestamp: "2026-03-12T10:02:19.773Z",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "The test runner takes one file.", thinkingSignature: "sig-placeholder-1" },
					{ type: "text", text: "I will run that file." },
					{ type: "toolCall", id: call, name: "bash", arguments: { command: "node --test tests/parser.test.js" } },
				],
				api: "anthropic-messages",
				provider: "fixture-provider",
				model: "fixture-model-small",
				usage,
				stopReason: "toolUse",
				timestamp: 1773297739773,
				responseId: "resp_7d2e4f6a8b0c1d3e5f7a9b1c3d5e7f9a",
			},
		}),
		JSON.stringify({
			type: "message",
			id: "f7a9c1e3",
			parentId: "e5f7a9c1",
			timestamp: "2026-03-12T10:02:21.010Z",
			message: { role: "toolResult", toolCallId: call, toolName: "bash", content: [{ type: "text", text: "12 tests passed" }], isError: false, timestamp: 1773297741010 },
		}),
		JSON.stringify({
			type: "message",
			id: "a9c1e3f5",
			parentId: "f7a9c1e3",
			timestamp: "2026-03-12T10:02:24.900Z",
			message: {
				role: "assistant",
				content: [{ type: "thinking", thinking: "All of them passed.", thinkingSignature: "sig-placeholder-2" }, { type: "text", text: "All 12 tests passed." }],
				api: "anthropic-messages",
				provider: "fixture-provider",
				model: "fixture-model-small",
				usage,
				stopReason: "stop",
				timestamp: 1773297744900,
				responseId: "resp_1b3d5f7a9c1e3f5a7b9d1c3e5f7a9b1d",
			},
		}),
	];
}

/** The roles of the fixture's entries, in the order of its lines. */
export const HEADERLESS_PI_ROLES = ["custom_message", "user", "assistant", "toolResult", "assistant"] as const;
