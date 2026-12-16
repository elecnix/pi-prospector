/**
 * Component tests for the writing-turns analyzer and its corpus output,
 * exercised end-to-end through the real AnalyzerFramework. Hand-written
 * synthetic rows, no network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	tempDb,
	insertSession,
	insertMessages,
	mockFramework,
	readAnalyzerNodes,
	runAnalyzerOverSession,
	expectPlainRerunIsNoOpFill,
	type TestMessage,
} from "./helpers.js";
import { writingTurnsAnalyzer, type WritingText } from "../../src/analyze/analyzers/writing-turns/index.js";
import { renderOutputs, resolveOutputs } from "../../src/analyze/outputs.js";

const PROSE = "The retry loop now stops after three attempts. Each attempt waits twice as long as the one before it.";

/** A session that opens a pull request with a heredoc body file and reports to its parent twice. */
function session(day: string): TestMessage[] {
	const command = `B=$(mktemp) && cat > "$B" <<'EOF'\n${PROSE}\nEOF\ngh pr create --title "fix: stop retrying" --body-file "$B"`;
	return [
		{ role: "user", text: "Open the pull request.", timestamp: `${day}T10:00:00.000Z` },
		{ role: "assistant", toolCalls: [{ id: "c1", name: "bash", arguments: { command } }], timestamp: `${day}T10:00:05.000Z`, model: "model-a" },
		{ role: "toolResult", toolResults: [{ toolCallId: "c1", toolName: "bash", isError: false, textLength: 40 }], text: "https://github.com/acme/widgets/pull/1", timestamp: `${day}T10:00:09.000Z` },
		{ role: "assistant", toolCalls: [{ id: "c2", name: "parent_report", arguments: { status: "progress", text: "Opened." } }], timestamp: `${day}T10:00:10.000Z` },
		{ role: "toolResult", toolResults: [{ toolCallId: "c2", toolName: "parent_report", isError: false, textLength: 2 }], text: "ok", timestamp: `${day}T10:00:11.000Z` },
		{ role: "assistant", toolCalls: [{ id: "c3", name: "parent_report", arguments: { status: "progress", text: "Opened." } }], timestamp: `${day}T10:00:12.000Z` },
		{ role: "toolResult", toolResults: [{ toolCallId: "c3", toolName: "parent_report", isError: false, textLength: 2 }], text: "ok", timestamp: `${day}T10:00:13.000Z` },
		{ role: "assistant", text: "Done: the pull request is open.", timestamp: `${day}T10:00:14.000Z` },
	];
}

describe("writing-turns component test", () => {
	it("writes one message-anchored metric node per text", async () => {
		const { db, close } = await tempDb();
		try {
			const nodes = await runAnalyzerOverSession(db, writingTurnsAnalyzer, "wt-1", session("2026-10-01"));
			const texts = nodes.map((n) => JSON.parse(n.content_json) as WritingText).sort((a, b) => a.message_index - b.message_index || a.field.localeCompare(b.field));
			assert.deepEqual(texts.map((t) => [t.kind, t.audience]), [["pr_body", "person"], ["pr_title", "person"], ["agent_message", "agent"], ["agent_message", "agent"]]);
			assert.ok(nodes.every((n) => n.node_kind === "metric"));
			assert.equal(texts.find((t) => t.kind === "pr_body")!.text, PROSE);
			assert.equal(texts.find((t) => t.kind === "pr_body")!.model, "model-a");
		} finally {
			await close();
		}
	});

	it("plans nothing for an empty transcript", async () => {
		const { db, close } = await tempDb();
		try {
			assert.equal((await runAnalyzerOverSession(db, writingTurnsAnalyzer, "wt-empty", [])).length, 0);
		} finally {
			await close();
		}
	});

	it("a plain re-run is a no-op fill", async () => {
		const { db, close } = await tempDb();
		try {
			// The shared check expects one unit, so the session writes one text.
			const oneText: TestMessage[] = [
				{ role: "assistant", toolCalls: [{ id: "r1", name: "bash", arguments: { command: `git commit -m "fix: stop retrying"` } }], timestamp: "2026-10-01T10:00:00.000Z" },
				{ role: "toolResult", toolResults: [{ toolCallId: "r1", toolName: "bash", isError: false, textLength: 2 }], text: "ok", timestamp: "2026-10-01T10:00:01.000Z" },
			];
			await expectPlainRerunIsNoOpFill(db, writingTurnsAnalyzer, "wt-rerun", oneText);
		} finally {
			await close();
		}
	});

	it("a later call that sends a draft revises the draft's node rather than adding a second one", async () => {
		const { db, close } = await tempDb();
		try {
			const draft = `B=$(mktemp) && cat > "$B" <<'EOF'\n${PROSE}\nEOF\nprintf '%s' "$B"`;
			const first: TestMessage[] = [
				{ role: "assistant", toolCalls: [{ id: "d1", name: "bash", arguments: { command: draft } }], timestamp: "2026-10-01T10:00:00.000Z" },
				{ role: "toolResult", toolResults: [{ toolCallId: "d1", toolName: "bash", isError: false, textLength: 20 }], text: "/tmp/tmp.Xy12", timestamp: "2026-10-01T10:00:01.000Z" },
			];
			const fw = mockFramework(db);
			await fw.register(writingTurnsAnalyzer);
			await insertSession(db, "wt-grow");
			await insertMessages(db, "wt-grow", first);
			await fw.run("wt-grow", {});
			const sent: TestMessage[] = [
				{ role: "assistant", toolCalls: [{ id: "d2", name: "bash", arguments: { command: "gh pr edit 3 --body-file /tmp/tmp.Xy12" } }], timestamp: "2026-10-01T10:01:00.000Z" },
				{ role: "toolResult", toolResults: [{ toolCallId: "d2", toolName: "bash", isError: false, textLength: 2 }], text: "ok", timestamp: "2026-10-01T10:01:01.000Z" },
			];
			await insertMessages(db, "wt-grow", sent);
			await fw.run("wt-grow", {});
			const resolved = resolveOutputs([writingTurnsAnalyzer], "writing-turns:corpus");
			const [result] = await renderOutputs(resolved, { db, options: {} });
			const lines = result!.artifacts[0]!.content.split("\n").filter(Boolean).map((l) => JSON.parse(l) as WritingText);
			assert.deepEqual(lines.map((t) => [t.kind, t.consumed_by_call_id]), [["pr_body", "d2"]]);
		} finally {
			await close();
		}
	});

	it("the corpus output filters by day and audience, and drops repeats unless told to keep them", async () => {
		const { db, close } = await tempDb();
		try {
			const fw = mockFramework(db);
			await fw.register(writingTurnsAnalyzer);
			for (const [id, day] of [["wt-a", "2026-10-01"], ["wt-b", "2026-10-03"]] as const) {
				await insertSession(db, id);
				await insertMessages(db, id, session(day));
				await fw.run(id, {});
			}
			assert.equal((await readAnalyzerNodes(db, "writing-turns")).length, 8);
			const resolved = resolveOutputs([writingTurnsAnalyzer], "writing-turns:corpus");
			const read = async (options: Record<string, string>): Promise<WritingText[]> => {
				const [result] = await renderOutputs(resolved, { db, options });
				return result!.artifacts[0]!.content.split("\n").filter(Boolean).map((l) => JSON.parse(l) as WritingText);
			};
			assert.equal((await read({})).length, 6);
			assert.equal((await read({ distinct: "false" })).length, 8);
			assert.deepEqual((await read({ since: "2026-10-02" })).map((t) => t.session_id), ["wt-b", "wt-b", "wt-b"]);
			assert.deepEqual((await read({ until: "2026-10-01", audience: "person" })).map((t) => t.kind).sort(), ["pr_body", "pr_title"]);
			assert.equal((await read({ audience: "agent" })).length, 2);
			await assert.rejects(renderOutputs(resolved, { db, options: { distinct: "yes" } }), /distinct must be/);
			assert.deepEqual((await read({ kind: "pr_title" })).map((t) => t.text), ["fix: stop retrying", "fix: stop retrying"]);
			await assert.rejects(renderOutputs(resolved, { db, options: { audience: "everyone" } }), /audience must be/);
			await assert.rejects(renderOutputs(resolved, { db, options: { since: "Oct 2" } }), /since must be/);
		} finally {
			await close();
		}
	});
});
