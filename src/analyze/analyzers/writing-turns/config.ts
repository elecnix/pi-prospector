/**
 * Configuration for the writing-turns analyzer.
 *
 * Every knob is part of the config fingerprint, like every other analyzer's
 * config: changing one marks prior nodes stale for the `config` reason, a plain
 * fill leaves them alone, and `--revise config` recomputes them with lineage
 * kept.
 */

import { Type, type Static } from "typebox";

export const WritingTurnsConfig = Type.Object({
	/** Tool names that run a shell command from their `command` argument. */
	shellToolNames: Type.Array(Type.String()),
	/**
	 * File extensions, lower case and with the dot, whose files hold prose. A
	 * write to any other file is code or data, unless a later command sends the
	 * file to a reader as a body, which makes its text prose wherever it lives.
	 */
	proseExtensions: Type.Array(Type.String()),
	/** Of the prose extensions, the ones whose files are HTML. */
	htmlExtensions: Type.Array(Type.String()),
	/**
	 * Whether to record messages one agent writes to another: a report to a
	 * parent, a message to a child or a peer, a subagent's brief. A person reads
	 * them only when they look, so they carry the audience `agent`.
	 */
	includeAgentAudience: Type.Boolean(),
	/** A text longer than this is cut, and the record says so. */
	maxTextChars: Type.Number(),
});
export type WritingTurnsConfig = Static<typeof WritingTurnsConfig>;

export const DEFAULT_WRITING_TURNS_CONFIG: WritingTurnsConfig = {
	shellToolNames: ["bash", "Bash", "shell", "run_shell_command", "exec_command"],
	proseExtensions: [".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc", ".html", ".htm"],
	htmlExtensions: [".html", ".htm"],
	includeAgentAudience: true,
	maxTextChars: 200_000,
};
