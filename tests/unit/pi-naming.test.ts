import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isChildRunSessionPath, piSessionStartFromFileName, parentSessionFromRunPath } from "../../src/sync/pi-naming.js";

const PARENT_ID = "aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const STEM = `/s/--proj/2026-08-19T01-00-00Z_${PARENT_ID}`;

describe("pi child-run layout", () => {
	it("recognises a run's session file only directly inside run-N", () => {
		assert.equal(isChildRunSessionPath(`${STEM}/2b83bd26/run-0/session.jsonl`), true);
		assert.equal(isChildRunSessionPath(`${STEM}/2b83bd26/run-12/session.jsonl`), true);
		assert.equal(isChildRunSessionPath(`${STEM}/2b83bd26/run-0/other.jsonl`), false);
		assert.equal(isChildRunSessionPath(`${STEM}/2b83bd26/runs/session.jsonl`), false);
		assert.equal(isChildRunSessionPath(`${STEM}.jsonl`), false);
	});

	it("reads the parent from the nearest session directory, for flat and nested runs", () => {
		assert.equal(parentSessionFromRunPath(`${STEM}/2b83bd26/run-0/session.jsonl`), PARENT_ID);
		assert.equal(parentSessionFromRunPath(`${STEM}/fffdcabd-711c-4e5e-ba5f-d9d77cb4afb7/run-0/session.jsonl`), PARENT_ID);
		assert.equal(parentSessionFromRunPath(`${STEM}/2b83bd26/run-0/session/4b5387b8/run-1/session.jsonl`), PARENT_ID);
		assert.equal(parentSessionFromRunPath("/s/--proj/loose/run-0/session.jsonl"), null);
	});
});

describe("the start time a pi file name records", () => {
	it("reads it back as the header wrote it, and only from a name pi gives its session files", () => {
		assert.equal(piSessionStartFromFileName(`2026-09-11T19-00-24-951Z_${PARENT_ID}.jsonl`), "2026-09-11T19:00:24.951Z");
		// The name guard is case-blind, so the start-time matcher reads the same name it accepts.
		assert.equal(piSessionStartFromFileName(`2026-09-11t19-00-24-951z_${PARENT_ID}.jsonl`), "2026-09-11T19:00:24.951Z");
		// A name with no milliseconds is not a name pi writes: the header's start time stays unknown.
		assert.equal(piSessionStartFromFileName(`2026-09-11T19-00-24Z_${PARENT_ID}.jsonl`), null);
		assert.equal(piSessionStartFromFileName(`2026-09-11T19-00-24-951Z_${PARENT_ID}`), null);
		assert.equal(piSessionStartFromFileName("session.jsonl"), null);
		assert.equal(piSessionStartFromFileName(`2026-09-11T19-00-24-951Z_loose.jsonl`), null);
	});
});
