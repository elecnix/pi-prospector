/**
 * Component tests for the tool-batching analyzer, exercised end-to-end
 * through the real AnalyzerFramework. Hand-written synthetic rows, no network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	tempDb,
	nodeEdges,
	runAnalyzerOverSession,
	expectPlainRerunIsNoOpFill,
	expectConfigChangeRevises,
	type TestMessage,
} from "./helpers.js";
import { toolBatchingAnalyzer, type ToolBatchingProperties } from "../../src/analyze/analyzers/tool-batching/index.js";

/** A Claude Code shaped session: one response split over two rows that share a provider message id. */
function batchedSession(): TestMessage[] {
	return [
		{ role: "user", text: "Read both files and run the tests." },
		{ role: "assistant", providerMessageId: "msg_a", toolCalls: [{ id: "r1", name: "read", arguments: { path: "a.ts" } }] },
		{ role: "assistant", providerMessageId: "msg_a", toolCalls: [{ id: "b1", name: "bash", arguments: { command: "cd repo && npm test" } }] },
		{ role: "toolResult", text: "x", toolResults: [{ toolCallId: "r1", toolName: "read", isError: false, textLength: 1 }] },
		{ role: "toolResult", text: "ok", toolResults: [{ toolCallId: "b1", toolName: "bash", isError: false, textLength: 2 }] },
		{ role: "assistant", providerMessageId: "msg_b", toolCalls: [{ id: "b2", name: "bash", arguments: { command: "git status" } }] },
		{ role: "toolResult", text: "clean", toolResults: [{ toolCallId: "b2", toolName: "bash", isError: false, textLength: 5 }] },
		{ role: "assistant", providerMessageId: "msg_c", text: "Done." },
	];
}

describe("tool-batching component test", () => {
	it("writes one session metric node that counts calls per step", async () => {
		const { db, close } = await tempDb();
		try {
			const nodes = await runAnalyzerOverSession(db, toolBatchingAnalyzer, "tb-1", batchedSession());
			assert.equal(nodes.length, 1);
			assert.equal(nodes[0]!.node_kind, "metric");
			const content = JSON.parse(nodes[0]!.content_json) as ToolBatchingProperties;
			assert.equal(content.steps_with_tools, 2);
			assert.equal(content.tool_calls, 3);
			assert.equal(content.multi_call_steps, 1);
			assert.equal(content.steps_from_row, 0);
			assert.equal(content.shell.calls, 2);
			assert.equal(content.shell.statements, 3);
			const anchors = (await nodeEdges(db, nodes[0]!.id)).filter((e) => e["edge_kind"] === "anchors");
			assert.deepEqual(
				anchors.map((e) => [e["to_ref_kind"], e["to_ref_id"]]),
				[["session", "tb-1"]],
			);
		} finally {
			await close();
		}
	});

	it("writes a zero measure for a session that made no tool call", async () => {
		const { db, close } = await tempDb();
		try {
			const nodes = await runAnalyzerOverSession(db, toolBatchingAnalyzer, "tb-none", [
				{ role: "user", text: "hello" },
				{ role: "assistant", text: "hi" },
			]);
			assert.equal(nodes.length, 1);
			const content = JSON.parse(nodes[0]!.content_json) as ToolBatchingProperties;
			assert.equal(content.steps_with_tools, 0);
		} finally {
			await close();
		}
	});

	it("plans nothing for an empty session", async () => {
		const { db, close } = await tempDb();
		try {
			assert.equal((await runAnalyzerOverSession(db, toolBatchingAnalyzer, "tb-empty", [])).length, 0);
		} finally {
			await close();
		}
	});

	it("is a no-op on a plain rerun", async () => {
		const { db, close } = await tempDb();
		try {
			await expectPlainRerunIsNoOpFill(db, toolBatchingAnalyzer, "tb-rerun", batchedSession());
		} finally {
			await close();
		}
	});

	it("revises its node when the config changes", async () => {
		const { db, close } = await tempDb();
		try {
			const { after } = await expectConfigChangeRevises(db, toolBatchingAnalyzer, "tb-cfg", batchedSession(), {
				shellToolNames: ["none"],
			});
			const current = after.map((n) => JSON.parse(n.content_json) as ToolBatchingProperties).find((c) => c.shell.calls === 0);
			assert.ok(current, "the revised node reads no shell call");
		} finally {
			await close();
		}
	});
});
