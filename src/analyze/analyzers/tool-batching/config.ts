/**
 * Configuration for the tool-batching analyzer.
 *
 * Every knob is part of the config fingerprint: changing one marks prior nodes
 * stale for the `config` reason.
 */

import { Type, type Static } from "typebox";

export const ToolBatchingConfig = Type.Object({
	/**
	 * Tool names treated as shell execution, whose `command` argument is split
	 * into statements. Compared case-insensitively. Sync names every harness's
	 * shell tool `bash`, so the default covers pi, Claude Code and Codex.
	 */
	shellToolNames: Type.Array(Type.String()),
});
export type ToolBatchingConfig = Static<typeof ToolBatchingConfig>;

export const DEFAULT_TOOL_BATCHING_CONFIG: ToolBatchingConfig = {
	shellToolNames: ["bash"],
};
