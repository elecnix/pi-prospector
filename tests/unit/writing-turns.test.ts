/**
 * Unit tests for the writing-turns analyzer's detection. Pure functions, no
 * database, no mocks, no real session data: hand-written synthetic rows only.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_WRITING_TURNS_CONFIG } from "../../src/analyze/analyzers/writing-turns/config.js";
import { docRole, findWritingTexts, type WritingText } from "../../src/analyze/analyzers/writing-turns/detect.js";
import { isProseLike, looksLikeCode, readerText } from "../../src/analyze/analyzers/writing-turns/extract.js";
import { writingTurnsAnalyzer } from "../../src/analyze/analyzers/writing-turns/index.js";
import { pythonLiterals, readPythonScript } from "../../src/analyze/analyzers/writing-turns/python.js";
import { readShellCommand, ghApiKinds } from "../../src/analyze/analyzers/writing-turns/read-shell.js";
import { shellStatements, splitHeredocs } from "../../src/analyze/analyzers/writing-turns/shell.js";
import { toolNameParts, toolTexts } from "../../src/analyze/analyzers/writing-turns/tools.js";
import type { AnalysisNodeRow, AnalyzerOutputContext, MessageRow } from "../../src/analyze/types.js";
import { makeMessageRow as row } from "./helpers.js";

let seq = 0;

/** An assistant row issuing one call, and the row carrying its result. */
function exchange(name: string, args: Record<string, unknown>, opts: { isError?: boolean; model?: string; result?: string } = {}): MessageRow[] {
	const id = `tc-${++seq}`;
	const text = opts.result ?? "ok";
	return [
		row({ id: `call-${id}`, role: "assistant", model: opts.model ?? "test-model", timestamp: `2026-10-01T10:00:${String(seq % 60).padStart(2, "0")}.000Z`, tool_calls: JSON.stringify([{ id, name, arguments: args }]) }),
		row({
			id: `result-${id}`,
			role: "toolResult",
			content_text: text,
			tool_results: JSON.stringify([{ toolCallId: id, toolName: name, isError: opts.isError ?? false, textLength: text.length }]),
		}),
	];
}

const bash = (command: string, opts: { isError?: boolean } = {}): MessageRow[] => exchange("bash", { command }, opts);

function texts(...rows: MessageRow[][]): WritingText[] {
	return findWritingTexts("s1", rows.flat(), DEFAULT_WRITING_TURNS_CONFIG);
}

const PROSE = "The retry loop now stops after three attempts. Each attempt waits twice as long as the one before it.";
const PROSE2 = "The guide explains the retry loop in detail. It lists each setting the loop reads when it starts.";

/** Each text a shell command sends, as its kind and one other field. */
function sent(command: string, field: "text" | "via" | "field" = "text"): string[][] {
	return readShellCommand(command).texts.map((t) => [t.kind, t[field]]);
}

/** The keys of the files a shell command sends to a reader. */
function consumerKeys(command: string): string[] {
	return readShellCommand(command).consumers.map((c) => c.key);
}

describe("splitHeredocs", () => {
	it("takes each body out and leaves a numbered placeholder", () => {
		const { skeleton, heredocs } = splitHeredocs(`cat > a.md <<'EOF'\nline one\nEOF\ncat > b.md <<EOF\nline two\nEOF\necho done`);
		assert.equal(skeleton, "cat > a.md <<__HD0__\ncat > b.md <<__HD1__\necho done");
		assert.deepEqual(heredocs.map((h) => [h.delimiter, h.body, h.expands]), [["EOF", "line one", false], ["EOF", "line two", true]]);
	});

	it("closes a body at a delimiter followed by the parenthesis of its substitution", () => {
		const { skeleton, heredocs } = splitHeredocs(`gh pr comment 1 --body "$(cat <<'EOF'\nHello there.\nEOF)"`);
		assert.equal(heredocs[0]!.body, "Hello there.");
		assert.equal(skeleton, `gh pr comment 1 --body "$(cat <<__HD0__\n)"`);
	});

	it("strips leading tabs for <<- and ignores a here-string and a quoted <<", () => {
		assert.equal(splitHeredocs("cat <<-END\n\tindented\n\tEND").heredocs[0]!.body, "indented");
		assert.equal(splitHeredocs("grep x <<< 'a b'").heredocs.length, 0);
		assert.equal(splitHeredocs(`echo "a << b"`).heredocs.length, 0);
		assert.equal(splitHeredocs("# cat <<EOF in a comment\necho hi").heredocs.length, 0);
	});
});

describe("shellStatements", () => {
	it("splits on separators, keeps pipes inside a statement, and keeps a substitution whole", () => {
		const statements = shellStatements(`B=$(mktemp) && cat "$B" | tee x.md; echo "a && b"`);
		assert.deepEqual(statements.map((s) => s.map((w) => w.text)), [["B=$(mktemp)"], ["cat", "$B", "|", "tee", "x.md"], ["echo", "a && b"]]);
		assert.deepEqual(statements[0]![0]!.subs, ["mktemp"]);
	});

	it("reads (( after a reserved word or ! as arithmetic", () => {
		for (const opening of ["if(( n = 1 << 2 )); then", "while(( n << 1 )); do", "!(( n << 1 )) && {"]) {
			const { skeleton, heredocs } = splitHeredocs(`${opening}\n  gh pr create --title "Fix retries" --body done\nfi`);
			assert.deepEqual(heredocs, [], opening);
			assert.equal(skeleton.split("\n").length, 3, opening);
		}
	});

	it("closes a heredoc only at a line that is exactly its delimiter", () => {
		assert.deepEqual(splitHeredocs("cat <<'EOF'\nline one\nEOF \nline two\nEOF").heredocs.map((h) => h.body), ["line one\nEOF \nline two"]);
	});

	it("reads << inside arithmetic as a shift, not a heredoc", () => {
		for (const shift of ["echo $((1 << 2))", "(( n = 1 << 2 ))", `echo "$((1 << 2))"`]) {
			const { skeleton, heredocs } = splitHeredocs(`${shift}\ngh pr create --title "Fix retries" --body done`);
			assert.deepEqual(heredocs, [], shift);
			assert.equal(skeleton.split("\n").length, 2, shift);
		}
	});

	it("reads quoted or escaped digits before > as a word, and bare digits as a descriptor", () => {
		for (const command of [`echo "2">out`, "echo \\2>out"]) {
			assert.deepEqual(shellStatements(command)[0]!.map((w) => [w.text, w.redirect]), [["echo", null], ["2", null], [">", ">"], ["out", null]], command);
		}
		assert.deepEqual(shellStatements("echo hi 2>err")[0]!.map((w) => [w.text, w.redirect]), [["echo", null], ["hi", null], ["2>", "2>"], ["err", null]]);
	});

	it("keeps a double-quoted backtick substitution whole, its own quotes included", () => {
		const [word] = shellStatements('echo "a `printf "%s" x` b"')[0]!.slice(1);
		assert.deepEqual([word!.text, word!.subs], ['a `printf "%s" x` b', ['printf "%s" x']]);
	});

	it("ends a heredoc at its delimiter and a closing parenthesis only inside a substitution", () => {
		const { heredocs } = splitHeredocs("cat > a.md <<'EOF'\nLine one.\nEOF) is not the end.\nLine three.\nEOF\ngh pr create --body-file a.md");
		assert.equal(heredocs[0]!.body, "Line one.\nEOF) is not the end.\nLine three.");
	});

	it("reads a here-string as an operator whose word is the input, not a file", () => {
		assert.deepEqual(shellStatements("cat <<< notes.md")[0]!.map((w) => [w.text, w.redirect]), [["cat", null], ["<<<", "<<<"], ["notes.md", null]]);
	});

	it("reads a backtick substitution inside double quotes", () => {
		assert.deepEqual(shellStatements('echo "a `date` b"')[0]![1]!.subs, ["date"]);
	});

	it("splits a redirection glued to the word before it", () => {
		assert.deepEqual(shellStatements("cat a.md>b.md 2>/dev/null")[0]!.map((w) => w.text), ["cat", "a.md", ">", "b.md", "2>", "/dev/null"]);
	});

	it("reads redirections as operators with a target", () => {
		const [words] = shellStatements(`cat >"$F" 2>&1`);
		assert.deepEqual(words!.map((w) => [w.text, w.redirect]), [["cat", null], [">", ">"], ["$F", null], ["2>&", "2>&"], ["1", null]]);
	});

	it("decodes ANSI-C quoting", () => {
		assert.equal(shellStatements(`git commit -m $'subject\\n\\nbody'`)[0]![3]!.text, "subject\n\nbody");
	});
});

describe("readShellCommand: gh", () => {
	it("skips a gh api field named like an object property", () => {
		assert.deepEqual(sent("gh api repos/o/r/issues -F constructor=x -f toString=y -f title=Fix"), [["issue_title", "Fix"]]);
	});

	it("names one file the same way with or without a ./ or a .. step", () => {
		for (const [written, sentAs] of [["./body.md", "body.md"], ["notes/../body.md", "./body.md"], ["/tmp/x/./body.md", "/tmp/x/body.md"]]) {
			const all = texts(bash(`cat > ${written} <<'EOF'\n${PROSE}\nEOF\ngh pr create --title "fix: retries" --body-file ${sentAs}`));
			assert.deepEqual(all.map((t) => [t.kind, t.via]), [["pr_title", "shell_flag"], ["pr_body", "heredoc"]], written);
		}
	});

	it("reads standard input from a file redirection, a here-string, or a cat that also redirects", () => {
		assert.deepEqual(consumerKeys("cat body.md 2>/dev/null | gh pr comment 1 -F -"), ["body.md"]);
		// The descriptor of `2>&1` is the redirection's target, so no reader takes it for an operand.
		assert.deepEqual(consumerKeys("cat body.md 2>&1 | gh pr comment 1 -F -"), ["body.md"]);
		assert.deepEqual(consumerKeys("cat < body.md | gh pr comment 1 -F -"), ["body.md"]);
		assert.deepEqual(consumerKeys("gh pr comment 1 -F - < body.md"), ["body.md"]);
		assert.deepEqual(sent(`gh pr comment 1 -F - <<< "The retry loop stops now."`), [["pr_comment", "The retry loop stops now."]]);
		assert.deepEqual(consumerKeys("cat <<< notes.md | gh pr comment 1 -F -"), []);
	});

	it("puts a file read inside a longer flag value into the text, and leaves an unknown substitution as written", () => {
		const all = texts(exchange("write", { file_path: "/tmp/body.md", content: PROSE }), bash(`gh pr create --title "fix: retries" --body "Fixes the loop.\n\n$(cat /tmp/body.md)"`));
		assert.equal(all.find((t) => t.kind === "pr_body")!.text, `Fixes the loop.\n\n${PROSE}`);
		assert.deepEqual(sent(`gh pr comment 1 --body "Ran on $(date)."`), [["pr_comment", "Ran on $(date)."]]);
	});

	it("reads --title and --body flags of gh pr create", () => {
		const r = readShellCommand(`cd /repo && gh pr create --base main --title "fix: stop the retry loop" --body "${PROSE}"`);
		assert.deepEqual(r.texts.map((t) => [t.kind, t.via, t.text]), [["pr_title", "shell_flag", "fix: stop the retry loop"], ["pr_body", "shell_flag", PROSE]]);
	});

	it("reads a heredoc fed to --body through a command substitution", () => {
		const r = readShellCommand(`gh pr edit 7 --body "$(cat <<'EOF'\n${PROSE}\nEOF\n)"`);
		assert.deepEqual(r.texts.map((t) => [t.kind, t.via, t.text]), [["pr_body", "heredoc", PROSE]]);
	});

	it("follows a variable that holds a heredoc", () => {
		assert.deepEqual(sent(`BODY=$(cat <<'EOF'\n${PROSE}\nEOF\n)\ngh issue comment 3 --body "$BODY"`), [["issue_comment", PROSE]]);
	});

	it("turns --body-file into a consumer and a heredoc into a write of the same key", () => {
		const r = readShellCommand(`B=$(mktemp) && cat > "$B" <<'EOF'\n${PROSE}\nEOF\ngh pr comment 12 --body-file "$B"`);
		assert.deepEqual(r.writes.map((w) => [w.key, w.text]), [["$B", PROSE]]);
		assert.deepEqual(r.consumers.map((c) => [c.key, c.reader.as === "text" ? c.reader.kind : "json"]), [["$B", "pr_comment"]]);
	});

	it("resolves a variable bound to a literal path", () => {
		assert.deepEqual(consumerKeys(`F=/tmp/review.md; gh pr review 5 --approve -F "$F"`), ["/tmp/review.md"]);
	});

	it("reads a heredoc sent to standard input with -F -", () => {
		assert.deepEqual(sent(`gh pr comment 2 -F - <<'EOF'\n${PROSE}\nEOF`, "via"), [["pr_comment", "heredoc"]]);
	});

	it("reads a file piped into a gh command that reads standard input", () => {
		assert.deepEqual(consumerKeys(`cat notes/reply.md | gh pr comment 2 --body-file -`), ["notes/reply.md"]);
	});

	it("reads gh release notes and gh pr merge subjects", () => {
		const r = readShellCommand(`gh release create v1.2.0 --title "v1.2.0" --notes "Adds retries."; gh pr merge 4 --squash --subject "feat: retries"`);
		assert.deepEqual(r.texts.map((t) => t.kind), ["release_title", "release_notes", "commit_message"]);
	});

	it("finds a gh call inside a command substitution", () => {
		assert.deepEqual(sent(`URL=$(gh pr create --title "docs: explain retries" --fill-verbose)`), [["pr_title", "docs: explain retries"]]);
	});

	it("skips a wrapper's options and their values to find the program", () => {
		assert.deepEqual(sent(`sudo -u builder gh pr create --title "fix: retries"`), [["pr_title", "fix: retries"]]);
		assert.deepEqual(sent(`timeout -k 5 30 gh pr comment 1 --body "Done."`), [["pr_comment", "Done."]]);
		assert.deepEqual(sent(`env -u PAGER GH_HOST=example.com gh pr comment 1 --body "Done."`), [["pr_comment", "Done."]]);
		assert.deepEqual(sent(`timeout --signal=KILL 30s git commit -m "fix: retries"`), [["commit_message", "fix: retries"]]);
		assert.deepEqual(sent(`sudo -Eu builder gh pr create --title "fix: retries"`), [["pr_title", "fix: retries"]]);
		assert.deepEqual(sent(`sudo -ubuilder gh pr create --title "fix: retries"`), [["pr_title", "fix: retries"]]);
	});

	it("reads a body file named in a backtick substitution inside double quotes", () => {
		assert.deepEqual(consumerKeys('gh pr comment 1 --body "`cat reply.md`"'), ["reply.md"]);
	});

	it("reads nothing from a command that only mentions gh", () => {
		assert.deepEqual(readShellCommand(`grep -n "gh pr create --body x" notes.txt`).texts, []);
		assert.deepEqual(readShellCommand(`echo 'gh pr comment 1 --body hi'`).texts, []);
		assert.deepEqual(readShellCommand(`gh pr view 3 --json body --jq .body`).texts, []);
	});
});

describe("readShellCommand: gh api", () => {
	it("reads a comment body sent as a field", () => {
		assert.deepEqual(sent(`gh api repos/acme/widgets/pulls/9/comments/77/replies -f body="Fixed in the next commit."`), [["pr_comment", "Fixed in the next commit."]]);
	});

	it("reads -F body=@file as a consumer, and --input as a JSON payload", () => {
		const r = readShellCommand(`gh api -X PATCH repos/acme/widgets/issues/3 -F body=@/tmp/issue.md; gh api repos/acme/widgets/pulls/4/reviews --input review.json`);
		assert.deepEqual(r.consumers.map((c) => [c.key, c.reader.as]), [["/tmp/issue.md", "text"], ["review.json", "json"]]);
	});

	it("records a title field as plain text whatever the field is called", () => {
		const r = readShellCommand(`gh api repos/acme/widgets/releases -f tag_name=v1.2.0 -f name="v1.2.0" -f body="Adds retries."`);
		assert.deepEqual(r.texts.map((t) => [t.kind, t.format]), [["release_title", "plain"], ["release_notes", "markdown"]]);
	});

	it("maps each endpoint to the kinds its fields carry", () => {
		assert.deepEqual(ghApiKinds("repos/a/b/issues/1/comments", "", ["body"]), { body: "issue_comment" });
		assert.deepEqual(ghApiKinds("/repos/a/b/pulls/2", "PATCH", ["title"]), { title: "pr_title", body: "pr_body" });
		assert.equal(ghApiKinds("repos/a/b/pulls/2", "", []), null);
		assert.equal(ghApiKinds("repos/a/b/pulls/2", "GET", ["per_page"]), null);
		assert.equal(ghApiKinds("repos/a/b/actions/runs", "POST", ["ref"]), null);
	});
});

describe("readShellCommand: git", () => {
	it("joins repeated -m flags into one message", () => {
		assert.deepEqual(sent(`git add -A && git commit -m "fix: stop retrying" -m "${PROSE}"`), [["commit_message", `fix: stop retrying\n\n${PROSE}`]]);
	});

	it("reads -am, global options, and a heredoc on standard input", () => {
		assert.equal(readShellCommand(`git -C /repo commit -am "docs: typo"`).texts[0]!.text, "docs: typo");
		assert.deepEqual(sent(`GIT_EDITOR=false git commit -F - <<'EOF'\nfeat: retries\n\n${PROSE}\nEOF`, "via"), [["commit_message", "heredoc"]]);
	});

	it("reads a message sent from a file through -m, beside a literal one", () => {
		const r = readShellCommand(`git commit -m "fix: retries" -m "$(cat /tmp/body.txt)"`);
		assert.deepEqual(r.texts.map((t) => [t.kind, t.text]), [["commit_message", "fix: retries"]]);
		assert.deepEqual(r.consumers.map((c) => [c.key, c.reader.as === "text" ? c.reader.kind : ""]), [["/tmp/body.txt", "commit_message"]]);
	});

	it("reads -F with a path as a consumer and skips --amend --no-edit", () => {
		assert.deepEqual(consumerKeys(`git commit -F $TMPDIR/msg.txt`), ["$TMPDIR/msg.txt"]);
		assert.deepEqual(readShellCommand(`git commit --amend --no-edit`).texts, []);
	});
});

describe("readShellCommand: mcporter", () => {
	it("reads a ticket's title and description from --args JSON", () => {
		assert.deepEqual(sent(`mcporter call linear save_issue --args '{"title":"Retries never stop","description":"${PROSE}","team":"ENG"}'`, "field"), [["ticket_title", "title"], ["ticket_body", "description"]]);
	});

	it("reads nothing from a state change", () => {
		assert.deepEqual(readShellCommand(`mcporter call linear save_issue --args '{"id":"ENG-12","state":"Done"}'`).texts, []);
	});

	it("reads server.tool form with key=value and key=@file", () => {
		const r = readShellCommand(`mcporter call linear.save_comment issueId=ENG-12 body="Shipped in v2."; mcporter call linear.save_comment issueId=ENG-13 body=@/tmp/c.md`);
		assert.deepEqual(r.texts.map((t) => t.text), ["Shipped in v2."]);
		assert.deepEqual(r.consumers.map((c) => [c.key, c.reader.as === "text" ? c.reader.kind : ""]), [["/tmp/c.md", "ticket_comment"]]);
	});

	it("reads a JSON payload written by a heredoc to a temp file and passed with $(cat file)", () => {
		const r = readShellCommand(`TB=$(mktemp) && cat > "$TB" <<'EOF'\n{"title":"Retries never stop","description":"${PROSE}"}\nEOF\nmcporter call linear save_issue --args "$(cat "$TB")"`);
		assert.deepEqual(r.writes.map((w) => w.key), ["$TB"]);
		assert.deepEqual(r.consumers.map((c) => [c.key, c.reader.as]), [["$TB", "json"]]);
	});
});

describe("readShellCommand: file writes", () => {
	it("reads cat > file, cat >> file and a heredoc piped to tee", () => {
		const r = readShellCommand(`cat > notes.md <<'EOF'\nA\nEOF\ncat >> notes.md <<'EOF'\nB\nEOF\ncat <<'EOF' | tee -a log.md\nC\nEOF`);
		assert.deepEqual(r.writes.map((w) => [w.key, w.text, w.append]), [["notes.md", "A", false], ["notes.md", "B", true], ["log.md", "C", true]]);
	});

	it("reads a tee target glued to a redirection", () => {
		assert.deepEqual(readShellCommand(`cat <<'EOF' | tee notes.md>/dev/null\nA\nEOF`).writes.map((w) => w.key), ["notes.md"]);
	});

	it("writes nothing for a heredoc fed to an interpreter", () => {
		const r = readShellCommand(`python3 - <<'PY'\nprint("hello")\nPY`);
		assert.deepEqual([r.texts, r.writes, r.consumers], [[], [], []]);
	});
});

describe("toolTexts", () => {
	it("splits a tool name into its server and bare name", () => {
		assert.deepEqual(toolNameParts("mcp__plugin_cards_cards__card_post"), { tool: "card_post", server: "mcp__plugin_cards_cards" });
		assert.deepEqual(toolNameParts("card_post"), { tool: "card_post", server: "" });
	});

	it("reads a card's title, text and option descriptions, and skips tags and ids", () => {
		const t = toolTexts("card_post", "", { title: "Ship it?", text: PROSE, options: [{ label: "Yes", description: "This agent merges." }], tags: { repo: "acme/widgets" } });
		assert.deepEqual(t.map((x) => [x.field, x.kind]), [["title", "card"], ["text", "card"], ["options[0].label", "card"], ["options[0].description", "card"]]);
	});

	it("tells a tracker's create_issue from a forge's", () => {
		assert.deepEqual(toolTexts("create_issue", "mcp__linear", { title: "t", description: "d" }).map((x) => x.kind), ["ticket_title", "ticket_body"]);
		assert.deepEqual(toolTexts("create_issue", "mcp__github", { title: "t", body: "b" }).map((x) => x.kind), ["issue_title", "issue_body"]);
		assert.deepEqual(toolTexts("create_issue", "mcp__other", { title: "t" }), []);
	});

	it("reads Pi's ticket tool only when it writes", () => {
		assert.equal(toolTexts("linear_issue", "", { action: "create", title: "t" }).length, 1);
		assert.equal(toolTexts("linear_issue", "", { action: "list", query: "retries" }).length, 0);
	});

	it("reads a Slack reply only from a Slack server", () => {
		assert.deepEqual(toolTexts("reply", "mcp__plugin_slack-bot_slack-bot", { chat_id: "C1", text: "Done." }).map((x) => x.kind), ["slack_message"]);
		assert.deepEqual(toolTexts("reply", "mcp__forum", { text: "Done." }), []);
	});

	it("reads a tool name that only Slack uses under its bare name", () => {
		assert.deepEqual(toolTexts("slack_send_message", "", { channel: "C1", text: "Done." }).map((x) => x.kind), ["slack_message"]);
		assert.deepEqual(toolTexts("chat_postmessage", "", { channel: "C1", text: "Done." }).map((x) => x.kind), ["slack_message"]);
	});

	it("reads questions, plans and agent messages with their audience", () => {
		assert.deepEqual(toolTexts("askuserquestion", "", { questions: [{ question: "Which?", options: [{ label: "A", description: "Faster." }] }] }).map((x) => x.field), [
			"questions[0].question",
			"questions[0].options[0].label",
			"questions[0].options[0].description",
		]);
		assert.equal(toolTexts("exitplanmode", "", { plan: PROSE })[0]!.kind, "plan");
		assert.equal(toolTexts("parent_report", "", { status: "done", text: "Done." })[0]!.audience, "agent");
	});
});

describe("readerText", () => {
	it("puts each HTML table cell on its own line and each row in its own block", () => {
		assert.equal(readerText("<table><tr><th>Name</th><th>State</th></tr><tr><td>First</td><td>Second</td></tr></table>", "html").text, "Name\nState\n\nFirst\nSecond");
	});

	it("keeps a Markdown text as its reader sees it, with code blocks, trailers, the attribution line and the signature", () => {
		const raw = "From: test-agent\r\n\r\nRun `make` once.\n\n```bash\nmake test\n\n\n  make lint\n```\n\n~~~\nraw\n~~~\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nCo-Authored-By: Someone <x@example.com>\n";
		assert.deepEqual(readerText(raw, "markdown"), { text: raw.replace(/\r\n/g, "\n").trim(), codeBlocks: 2 });
	});

	it("keeps the visible text of an HTML page, writes a pre block as a fenced block, and drops what a reader never sees", () => {
		const html =
			'<!doctype html><html><head><style>p{}</style></head><body><!-- draft --><h1>Report</h1><p>Two of three runs &amp; one retry.</p><pre><code>a &lt; b\n\n\n  ```\n  indented</code></pre><script>x()</script><template><p>Hidden.</p></template><p>Co-Authored-By: Someone &lt;x@example.com&gt;</p><p>🤖 Generated with <a href="https://claude.com/claude-code">Claude Code</a></p></body></html>';
		assert.deepEqual(readerText(html, "html"), {
			text: "Report\n\nTwo of three runs & one retry.\n\n````\na < b\n\n\n  ```\n  indented\n````\n\nCo-Authored-By: Someone <x@example.com>\n\n🤖 Generated with Claude Code",
			codeBlocks: 1,
		});
	});
});

describe("isProseLike and looksLikeCode", () => {
	it("leaves an entity it does not know as written, even one named like an object property", () => {
		assert.equal(readerText("<p>A &constructor; B &toString; C &amp; D</p>", "html").text, "A &constructor; B &toString; C & D");
	});

	it("judges an HTML page by its visible text", () => {
		assert.equal(isProseLike("<p>The retry loop now stops after three attempts in a row.</p><p>Each attempt waits twice as long as the one before.</p>"), true);
		assert.equal(isProseLike("<pre>The retry loop now stops after three attempts in a row.\nEach attempt waits twice as long as the one before.</pre>"), false);
	});

	it("reads Markdown that quotes HTML tags in code spans as Markdown", () => {
		assert.equal(isProseLike("Wrap the sample in a `<pre>` element. Add the closing `</pre>` tag after the code. That keeps spacing."), true);
		assert.equal(isProseLike("Run `npm run typecheck --workspace api`. Then run `npm test --workspace api`."), true);
	});

	it("counts sentences that end inside emphasis or with an ellipsis", () => {
		assert.equal(isProseLike("**The retry loop now stops after three attempts.** *Each attempt waits twice as long as the one before.*"), true);
		assert.equal(isProseLike("The retry loop now stops after three attempts... Each attempt waits twice as long as the one before…"), true);
	});

	it("counts a sentence of 25 characters, and one that quotes a sentence inside it", () => {
		assert.equal(isProseLike('Fix the retry loop twice. The tool prints "done." and exits.'), true);
	});

	it("counts a sentence that a hard wrap splits across lines", () => {
		assert.equal(isProseLike("The retry loop now stops after\nthree attempts in a row. Each attempt\nwaits twice as long as the one\nbefore it, up to a minute."), true);
	});

	it("judges a draft by its prose once its fenced code is out", () => {
		assert.equal(isProseLike(`${PROSE}\n\n\`\`\`ts\nconst a = 1;\nconst b = 2;\nreturn a;\nconst c = 3;\n\`\`\``), true);
	});

	it("reads Markdown bullets as prose, and a block comment's star lines as code", () => {
		assert.equal(looksLikeCode("* The loop stops after three tries.\n* Each try waits longer.\n* A failure is logged."), false);
		assert.equal(looksLikeCode("/**\n * Retries the call.\n * Waits between tries.\n */\nexport function retry() {\n}"), true);
	});
});

describe("findWritingTexts", () => {
	it("records a tool-argument text with its call, model and outcome", () => {
		const [t] = texts(exchange("mcp__plugin_cards_cards__card_post", { title: "Merge the retry fix?" }, { model: "model-a" }));
		assert.equal(t!.kind, "card");
		assert.equal(t!.model, "model-a");
		assert.equal(t!.outcome, "ok");
		assert.equal(t!.via, "tool_argument");
		assert.equal(t!.message_index, 0);
	});

	it("gives a heredoc body the kind of the flag that reads it in the same command", () => {
		// The title is a flag; the body arrives by file.
		const all = texts(bash(`D=$(mktemp -d); cat > "$D/body.md" <<'EOF'\n${PROSE}\nEOF\ngh pr create --title "fix: retries" --body-file "$D/body.md"`));
		assert.deepEqual(all.map((x) => [x.kind, x.via, x.path]), [["pr_title", "shell_flag", null], ["pr_body", "heredoc", "$D/body.md"]]);
	});

	it("reads the text editor tool's replacement, insertion and new file", () => {
		const all = texts(
			exchange("str_replace_based_edit_tool", { command: "str_replace", path: "/repo/README.md", old_str: "Old passage.", new_str: PROSE }),
			exchange("str_replace_based_edit_tool", { command: "insert", path: "/repo/README.md", insert_line: 3, new_str: PROSE }),
			exchange("str_replace_based_edit_tool", { command: "create", path: "/repo/docs/guide.md", file_text: PROSE }),
		);
		assert.deepEqual(all.map((t) => [t.via, t.field, t.path, t.replaces]), [["file_edit", "new_str", "/repo/README.md", "Old passage."], ["file_edit", "new_str", "/repo/README.md", null], ["file_write", "file_text", "/repo/docs/guide.md", null]]);
	});

	it("keeps the text after a file read that opens a flag's value", () => {
		const all = texts(exchange("write", { file_path: "/tmp/c.md", content: PROSE }), bash(`gh pr comment 1 --body "$(cat /tmp/c.md) (draft)"`));
		assert.deepEqual(all.map((t) => [t.kind, t.text]), [["pr_comment", `${PROSE} (draft)`]]);
	});

	it("links a send to its exact path, not to a same-named relative file written later", () => {
		const all = texts(
			exchange("write", { file_path: "/tmp/pr-body.md", content: PROSE }),
			bash(`cat > pr-body.md <<'EOF'\n${PROSE2}\nEOF`),
			bash(`gh pr create --title "fix: retries" --body-file /tmp/pr-body.md`),
		);
		assert.deepEqual(all.map((t) => [t.kind, t.text]), [["pr_body", PROSE], ["document", PROSE2], ["pr_title", "fix: retries"]]);
	});

	it("labels an mcporter argument by where its value came from", () => {
		const all = texts(bash(`mcporter call linear.save_comment issueId=ENG-12 body="$(cat <<'EOF'\n${PROSE}\nEOF\n)"`), bash(`mcporter call linear.save_comment issueId=ENG-13 body="Shipped in v2."`));
		assert.deepEqual(all.map((t) => [t.kind, t.via]), [["ticket_comment", "heredoc"], ["ticket_comment", "shell_flag"]]);
	});

	it("reads a git message or message file attached to a flag or a flag cluster", () => {
		assert.deepEqual(texts(bash(`git commit -am"fix: stop retrying"`)).map((t) => [t.kind, t.text]), [["commit_message", "fix: stop retrying"]]);
		const fromFile = texts(bash(`cat > msg.txt <<'EOF'\nfix: stop retrying\n\n${PROSE}\nEOF\ngit commit -aFmsg.txt`));
		assert.deepEqual(fromFile.map((t) => [t.kind, t.path]), [["commit_message", "msg.txt"]]);
	});

	it("links a later send of a printed path only to a draft whose call printed it", () => {
		const sent = bash(`F=$(mktemp) && cat > "$F" <<'EOF'\n${PROSE}\nEOF\necho "$F"`);
		sent[1]!.content_text = "/tmp/tmp.First1";
		const notes = bash(`G=$(mktemp) && cat > "$G" <<'EOF'\n${PROSE2}\nEOF`);
		const all = texts(sent, bash(`gh pr create --title "fix: retries" --body-file /tmp/tmp.First1`), notes, bash(`gh pr edit 3 --body-file /tmp/tmp.First1`));
		assert.deepEqual(all.filter((t) => t.kind !== "pr_title").map((t) => [t.kind, t.text]), [["pr_body", PROSE], ["document", PROSE2]]);
	});

	it("links every passage of a temp file built by a write and appends, in one call or across calls", () => {
		const one = bash(`F=$(mktemp) && cat > "$F" <<'EOF'\n${PROSE}\nEOF\ncat >> "$F" <<'EOF'\n${PROSE2}\nEOF\necho "$F"`);
		one[1]!.content_text = "/tmp/tmp.Both1";
		const send = (): MessageRow[] => bash(`gh issue create --title "Retries never stop" --body-file /tmp/tmp.Both1`);
		const kinds = (...rows: MessageRow[][]): string[] => texts(...rows).filter((t) => t.kind !== "issue_title").map((t) => t.kind);
		assert.deepEqual(kinds(one, send()), ["issue_body", "issue_body"]);
		const first = bash(`F=$(mktemp) && cat > "$F" <<'EOF'\n${PROSE}\nEOF\necho "$F"`);
		first[1]!.content_text = "/tmp/tmp.Both1";
		assert.deepEqual(kinds(first, bash(`cat >> "$F" <<'EOF'\n${PROSE2}\nEOF`), send()), ["issue_body", "issue_body"]);
	});

	it("links a send to the write of its exact path over a same-named file elsewhere", () => {
		const all = texts(
			exchange("write", { file_path: "/tmp/pr-body.md", content: PROSE }),
			exchange("write", { file_path: "/repo/docs/pr-body.md", content: PROSE2 }),
			bash(`gh pr create --title "fix: retries" --body-file /tmp/pr-body.md`),
		);
		assert.deepEqual(all.map((t) => [t.kind, t.path]), [["pr_body", "/tmp/pr-body.md"], ["document", "/repo/docs/pr-body.md"], ["pr_title", null]]);
	});

	it("links a later send of a printed mktemp path to the draft whose call printed it", () => {
		const draft = (text: string, bind: boolean, printed: string): MessageRow[] =>
			exchange("bash", { command: `${bind ? "F=$(mktemp) && " : ""}cat > "$F" <<'EOF'\n${text}\nEOF\necho "$F"` }, { result: printed });
		const send = bash(`gh issue create --title "Retries never stop" --body-file /tmp/tmp.First1`);
		const bodies = (...rows: MessageRow[][]): string[][] => texts(...rows).filter((t) => t.kind !== "issue_title").map((t) => [t.kind, t.text]);
		// A second call that binds `F` again writes a new file, so the first draft is still the one sent.
		assert.deepEqual(bodies(draft(PROSE, true, "/tmp/tmp.First1"), draft(PROSE2, true, "/tmp/tmp.Second2"), send), [["issue_body", PROSE], ["document", PROSE2]]);
		// A second call that writes `$F` without binding it rewrites the same file.
		assert.deepEqual(bodies(draft(PROSE, true, "/tmp/tmp.First1"), draft(PROSE2, false, ""), send), [["document", PROSE], ["issue_body", PROSE2]]);
	});

	it("reads the capitalized tool names Write and Edit", () => {
		const all = texts(
			exchange("Write", { file_path: "/repo/README.md", content: PROSE }),
			exchange("Edit", { file_path: "/repo/README.md", old_string: "three attempts", new_string: "four attempts" }),
		);
		assert.deepEqual(all.map((t) => [t.kind, t.via, t.text]), [["document", "file_write", PROSE], ["document", "file_edit", "four attempts"]]);
	});

	it("links a file written by the write tool to a later call that names it by file name", () => {
		const all = texts(
			exchange("write", { file_path: "/var/tmp/agent/pr-body.md", content: `${PROSE}\n\n\`\`\`sh\nnpm test\n\`\`\`` }),
			bash(`gh pr create --title "fix: retries" --body-file $TMPDIR/pr-body.md`),
		);
		const body = all.find((x) => x.kind === "pr_body")!;
		assert.equal(body.via, "file_write");
		assert.equal(body.text, `${PROSE}\n\n\`\`\`sh\nnpm test\n\`\`\``);
		assert.equal(body.code_blocks, 1);
		assert.ok(body.consumed_by_call_id);
	});

	it("links a draft written under a mktemp variable to the later call that sends it", () => {
		const all = texts(
			exchange("bash", { command: `B=$(mktemp) && cat > "$B" <<'EOF'\n${PROSE}\nEOF\nprintf '%s' "$B"` }, { result: "/var/folders/x/T/tmp.AbC123" }),
			bash(`gh pr edit 8 --body-file /var/folders/x/T/tmp.AbC123`),
		);
		assert.deepEqual(all.map((x) => [x.kind, x.via]), [["pr_body", "heredoc"]]);
	});

	it("keeps an unsent draft as a scratch document", () => {
		const [t] = texts(bash(`B=$(mktemp) && cat > "$B" <<'EOF'\n${PROSE}\nEOF`));
		assert.deepEqual([t!.kind, t!.doc_role], ["document", "scratch"]);
	});

	it("reads a JSON payload file through the tracker tool table", () => {
		const all = texts(
			exchange("write", { file_path: "/tmp/t.json", content: JSON.stringify({ title: "Retries never stop", description: PROSE }) }),
			bash(`mcporter call linear save_issue --args "$(cat /tmp/t.json)"`),
		);
		assert.deepEqual(all.map((x) => x.kind), ["ticket_title", "ticket_body"]);
	});

	it("gives a send to the last full write of its file, and keeps an overwritten draft unsent", () => {
		const all = texts(
			exchange("write", { file_path: "/tmp/pr-body.md", content: "First draft of the body. It says the loop retries forever." }),
			exchange("write", { file_path: "/tmp/pr-body.md", content: PROSE }),
			bash(`gh pr create --title "fix: retries" --body-file /tmp/pr-body.md`),
		);
		assert.deepEqual(all.map((t) => [t.kind, t.consumed_by_call_id !== null]), [["document", false], ["pr_body", true], ["pr_title", false]]);
	});

	it("sends every passage of a file built by appends and edits", () => {
		const all = texts(
			bash(`cat > reply.md <<'EOF'\nFirst part of the reply.\nEOF\ncat >> reply.md <<'EOF'\nSecond part of the reply.\nEOF`),
			exchange("edit", { file_path: "/work/reply.md", old_string: "First part", new_string: "Opening part" }),
			bash(`gh pr comment 3 --body-file reply.md`),
		);
		assert.deepEqual(all.map((t) => t.kind), ["pr_comment", "pr_comment", "pr_comment"]);
	});

	it("records a sent file as the reader got it, with later edits applied", () => {
		const all = texts(
			exchange("write", { file_path: "/tmp/p.md", content: PROSE }),
			exchange("edit", { file_path: "/tmp/p.md", old_string: "three attempts", new_string: "four attempts" }),
			bash(`gh pr create --title "fix: retries" --body-file /tmp/p.md`),
		);
		const body = all.filter((t) => t.kind === "pr_body");
		assert.deepEqual(body.map((t) => [t.via, t.text, t.replaces]), [
			["file_write", PROSE.replace("three attempts", "four attempts"), null],
			["file_edit", "four attempts", "three attempts"],
		]);
	});

	it("records a release title sent in a gh api JSON payload as plain text", () => {
		const all = texts(bash(`cat > rel.json <<'EOF'\n{"tag_name":"v1.2.0","name":"v1.2.0","body":"Adds retries."}\nEOF\ngh api repos/acme/widgets/releases --input rel.json`));
		assert.deepEqual(all.map((t) => [t.kind, t.format]), [["release_title", "plain"], ["release_notes", "markdown"]]);
	});

	it("records a prose file as a document and skips code and data files", () => {
		const all = texts(
			exchange("write", { file_path: "/repo/docs/retries.md", content: PROSE }),
			exchange("write", { file_path: "/repo/src/retry.ts", content: "export const x = 1;" }),
			exchange("write", { path: "/repo/README.md", content: PROSE }),
			exchange("write", { file_path: "/repo/report.html", content: `<p>${PROSE}</p>` }),
		);
		assert.deepEqual(all.map((x) => [x.kind, x.doc_role, x.format]), [["document", "docs", "markdown"], ["document", "readme", "markdown"], ["document", "page", "html"]]);
	});

	it("records an edit's new passage with the passage it replaced, for both harnesses", () => {
		const all = texts(
			exchange("edit", { file_path: "/repo/README.md", old_string: "Retries forever.", new_string: "Retries three times." }),
			exchange("edit", { path: "/repo/docs/a.md", edits: [{ oldText: "Old line.", newText: "New line." }] }),
			exchange("edit", { file_path: "/repo/src/a.ts", old_string: "a", new_string: "b" }),
		);
		assert.deepEqual(all.map((x) => [x.via, x.text, x.replaces]), [["file_edit", "Retries three times.", "Retries forever."], ["file_edit", "New line.", "Old line."]]);
	});

	it("records the outcome of a call that failed or went unanswered", () => {
		const failed = texts(bash(`git commit -m "fix: x"`, { isError: true }));
		assert.equal(failed[0]!.outcome, "error");
		const unanswered = texts([row({ id: "lonely", role: "assistant", tool_calls: JSON.stringify([{ id: "tc-x", name: "parent_report", arguments: { text: "Done." } }]) })]);
		assert.equal(unanswered[0]!.outcome, "unanswered");
	});

	it("drops messages to agents when the config leaves them out", () => {
		const rows = exchange("parent_report", { status: "done", text: "Done." });
		assert.equal(findWritingTexts("s1", rows, DEFAULT_WRITING_TURNS_CONFIG).length, 1);
		assert.equal(findWritingTexts("s1", rows, { ...DEFAULT_WRITING_TURNS_CONFIG, includeAgentAudience: false }).length, 0);
	});

	it("gives each text of a call its own stable id", () => {
		const rows = exchange("card_post", { title: "A?", text: PROSE });
		const a = findWritingTexts("s1", rows, DEFAULT_WRITING_TURNS_CONFIG);
		const b = findWritingTexts("s1", [...rows], DEFAULT_WRITING_TURNS_CONFIG);
		assert.equal(new Set(a.map((t) => t.text_id)).size, 2);
		assert.deepEqual(a.map((t) => t.text_id), b.map((t) => t.text_id));
	});

	it("skips chat replies", () => {
		assert.deepEqual(texts([row({ role: "assistant", content_text: PROSE })]), []);
	});
});

describe("readPythonScript", () => {
	it("replaces each literal with a placeholder and decodes escapes", () => {
		const { code, literals } = pythonLiterals(`p = "a\\nb"  # "not a literal"\ns = r'raw\\n'\nt = """one\ntwo"""\nf"{x}"`);
		assert.equal(code, "p = __S0__  \ns = __S1__\nt = __S2__\n__S3__");
		assert.deepEqual(literals.map((l) => [l.value, l.triple]), [["a\nb", false], ["raw\\n", false], ["one\ntwo", true], ["{x}", false]]);
	});

	it("reads a payload the script dumps as JSON, through a variable and a dict literal", () => {
		const r = readPythonScript(`import json, sys\ndesc = """${PROSE}"""\njson.dump({"title": "Retries never stop", "description": desc, "team": "ENG"}, open(sys.argv[1], "w"))`);
		assert.deepEqual(r.payload, { title: "Retries never stop", description: PROSE });
		assert.deepEqual(r.bodies, []);
	});

	it("reads replacements from .replace, a helper, and a list of pairs", () => {
		const r = readPythonScript(`s = open(p).read()\ndef rep(a, b):\n    global s\n    s = s.replace(a, b)\ns = s.replace("Old one.", "New one.")\nrep("Old two.", "New two.")\nfor a, b in [("Old three.", "New three.")]:\n    s = s.replace(a, b)`);
		assert.deepEqual(r.replacements.map(({ text, replaces }) => ({ text, replaces })), [
			{ text: "New one.", replaces: "Old one." },
			{ text: "New two.", replaces: "Old two." },
			{ text: "New three.", replaces: "Old three." },
		]);
	});

	it("takes pairs only from a list of pairs, never from another call's two arguments", () => {
		const r = readPythonScript(`s = open("/tmp/body.md").read().replace("Old line.", "New line.")\nopen("/tmp/body.md", "w").write(s)`);
		assert.deepEqual(r.replacements.map(({ text, replaces }) => ({ text, replaces })), [{ text: "New line.", replaces: "Old line." }]);
	});

	it("reads the payload from the object the script dumps, not from another dict", () => {
		const r = readPythonScript(`import json, sys\ndata = {"title": "Fix retries"}\ndata["description"] = """${PROSE}"""\njson.dump(data, open(sys.argv[1], "w"))\nheaders = {"title": "internal"}`);
		assert.deepEqual(r.payload, { title: "Fix retries", description: PROSE });
		assert.deepEqual(readPythonScript(`import json\nprint(json.dumps(dict(title="Fix retries", team="ENG")))\nlog(message="not sent")`).payload, { title: "Fix retries" });
	});

	it("resolves .replace arguments held in variables, each at the point it is used", () => {
		const r = readPythonScript(`s = open(p).read()\nold = """Old one."""\nnew = """New one."""\ns = s.replace(old, new, 1)\nold = "Old two."\nnew = "New two."\ns = s.replace(old, new)`);
		assert.deepEqual(r.replacements.map(({ text, replaces }) => ({ text, replaces })), [
			{ text: "New one.", replaces: "Old one." },
			{ text: "New two.", replaces: "Old two." },
		]);
		assert.deepEqual(r.bodies, []);
		assert.equal(r.readsFile, true);
	});

	it("takes replacements only on the text of the file the script read", () => {
		const r = readPythonScript(`import re\ns = open(p).read()\ntitle = name.replace("_", " ")\ns = re.sub(r"\\s+", " ", s)\nswap("a", "b")\ns = s.replace("Old line.", "New line.")\nout = open(q).read_text().replace("Old two.", "New two.")`);
		assert.deepEqual(r.replacements.map(({ text, replaces }) => ({ text, replaces })), [
			{ text: "New line.", replaces: "Old line." },
			{ text: "New two.", replaces: "Old two." },
		]);
	});

	it("finds the read on a line that holds several statements", () => {
		const r = readPythonScript(`import sys\np=sys.argv[1]; s=open(p).read()\nold="Old line."\nnew="New line."\nopen(p,"w").write(s.replace(old,new))`);
		assert.deepEqual(r.replacements.map((x) => x.text), ["New line."]);
	});

	it("counts a read that passes arguments", () => {
		const r = readPythonScript(`from pathlib import Path\nbody = Path(p).read_text(encoding="utf-8")\nbody = body.replace("Old.", "New.")\nPath(p).write_text(Path(p).read_text(encoding="utf-8").replace("Old two.", "New two."))`);
		assert.deepEqual(r.replacements.map((x) => x.text), ["New.", "New two."]);
	});

	it("lets a later key assignment win over the dict literal", () => {
		assert.deepEqual(readPythonScript(`import json\np = {"title": "Draft"}\np["title"] = "Final"\njson.dump(p, f)`).payload, { title: "Final" });
	});

	it("reads only the dump that writes the payload, not a debug print", () => {
		const r = readPythonScript(`import json, sys\nprint(json.dumps({"title": "debug"}))\npayload = {"title": "Real"}\njson.dump(payload, open(sys.argv[1], "w"))`);
		assert.deepEqual(r.payload, { title: "Real" });
		assert.deepEqual(readPythonScript(`import json\nprint(json.dumps({"title": "debug"}))\nopen(p, "w").write(json.dumps({"title": "Real"}))`).payload, { title: "Real" });
	});

	it("reads a path literal glued onto another value as the tail of a path", () => {
		const script = `d = sys.argv[1]\nopen(d + "/body.md", "w").write("""${PROSE}""")`;
		assert.deepEqual(readPythonScript(script).paths.map((p) => p.path), ["body.md"]);
		const all = texts(bash(`python3 - /tmp/x <<'PY'\n${script}\nPY`), bash(`gh pr create --title "fix: retries" --body-file /tmp/x/body.md`));
		assert.deepEqual(all.map((t) => [t.kind, t.via]), [["pr_body", "script_literal"], ["pr_title", "shell_flag"]]);
	});

	it("reads a script whose own names look like the reader's placeholders", () => {
		const r = readPythonScript(`import json\n__S1__ = "Real title."\njson.dump({"title": __S1__, "body": __S9__}, open("/tmp/x.json", "w"))`);
		assert.deepEqual(r.payload, { title: "Real title." });
	});

	it("binds a name only in an assignment, never in a keyword argument or a default", () => {
		const script = `import json\nbody = "Draft body text."\nclient.comment(body="LGTM")\ndef post(body="Default"):\n    pass\njson.dump({"body": body}, f)`;
		assert.deepEqual(readPythonScript(script).payload, { body: "Draft body text." });
	});

	it("reads a helper's edit from the arguments its parameters name", () => {
		const head = `body = open(p).read()\ndef rep(s, old, new):\n    return s.replace(old, new)\n`;
		for (const call of [`body = rep(body, "Old passage.", "New passage.")`, `body = rep(body, new="New passage.", old="Old passage.")`]) {
			assert.deepEqual(readPythonScript(head + call).replacements.map(({ text, replaces }) => [replaces, text]), [["Old passage.", "New passage."]], call);
		}
	});

	it("records a helper's edit once, at the call that passes its values", () => {
		const r = readPythonScript(`old = "Old passage."\nnew = "New passage."\ns = open(p).read()\ndef rep(old, new):\n    global s\n    s = s.replace(old, new)\nrep(old, new)`);
		assert.deepEqual(r.replacements.map(({ text, replaces }) => [replaces, text]), [["Old passage.", "New passage."]]);
	});

	it("reads each replacement of a chain", () => {
		const r = readPythonScript(`s = open(p).read().replace("First old.", "First new.").replace("Second old.", "Second new.")\nt = s.replace("Third old.", "Third new.").replace("Fourth old.", "Fourth new.", 1)`);
		assert.deepEqual(r.replacements.map(({ text, replaces }) => [replaces, text]), [["First old.", "First new."], ["Second old.", "Second new."], ["Third old.", "Third new."], ["Fourth old.", "Fourth new."]]);
	});

	it("records two replacements that share their new text", () => {
		const r = readPythonScript(`s = open(p).read()\nnew = "Updated text."\ns = s.replace("First old.", new)\ns = s.replace("Second old.", new)`);
		assert.deepEqual(r.replacements.map(({ text, replaces }) => [text, replaces]), [["Updated text.", "First old."], ["Updated text.", "Second old."]]);
	});

	it("leaves docstrings and other bare string statements out of the bodies", () => {
		const r = readPythonScript(`"""Rewrites the body."""\ndef rep(a, b):\n    """Replace one passage."""\n    pass\nopen(p, "w").write(\n    """${PROSE}"""\n)`);
		assert.deepEqual(r.bodies.map((b) => b.text), [PROSE]);
	});

	it("reads only the top-level fields of the dumped object", () => {
		assert.deepEqual(readPythonScript(`import json\njson.dump({"title": "Fix", "items": [{"body": "step 1"}], "meta": {"text": "x"}}, f)`).payload, { title: "Fix" });
	});

	it("lists the path literals the script names", () => {
		assert.deepEqual(readPythonScript(`p = '/tmp/x/body.md'\nq = "docs/guide.md"\nr = "not a path"`).paths.map((p) => p.path), ["/tmp/x/body.md", "docs/guide.md"]);
	});
});

describe("readShellCommand: Python heredocs", () => {
	it("keeps the text around a file read in an mcporter argument", () => {
		const all = texts(exchange("write", { file_path: "/tmp/c.md", content: PROSE }), bash(`mcporter call linear.save_comment issueId=ENG-12 body="Fixes the loop. $(cat /tmp/c.md)"`));
		assert.deepEqual(all.map((t) => [t.kind, t.text]), [["ticket_comment", `Fixes the loop. ${PROSE}`]]);
	});

	it("links a JSON payload written under a mktemp variable to the later call that sends it", () => {
		const all = texts(
			exchange("bash", { command: `TB=$(mktemp) && cat > "$TB" <<'EOF'\n{"title":"Retries never stop","description":"${PROSE}"}\nEOF\necho "$TB"` }, { result: "/tmp/tmp.Xa81Qz" }),
			bash(`mcporter call linear save_issue --args "$(cat /tmp/tmp.Xa81Qz)"`),
		);
		assert.deepEqual(all.map((t) => [t.kind, t.via]), [["ticket_title", "heredoc"], ["ticket_body", "heredoc"]]);
	});

	it("writes a payload to the script's first argument, which a later mcporter call sends", () => {
		const command = `payload=$(mktemp) && python3 - "$payload" <<'PY'\nimport json, sys\njson.dump({"title": "Retries never stop", "description": """${PROSE}"""}, open(sys.argv[1], "w"))\nPY\nmcporter call linear save_issue --args "$(cat "$payload")"`;
		const all = texts(bash(command));
		assert.deepEqual(all.map((t) => [t.kind, t.via]), [["ticket_title", "script_literal"], ["ticket_body", "script_literal"]]);
	});

	it("writes the replacements of a script that rewrites a body file, which a later call sends", () => {
		const edit = `python3 - <<'PY'\np = '/tmp/pr/body.md'\ns = open(p).read()\ns = s.replace("Retries forever.", "Retries three times.")\nopen(p, 'w').write(s)\nPY`;
		const all = texts(bash(edit), bash(`gh pr edit 4 --body-file /tmp/pr/body.md`));
		assert.deepEqual(all.map((t) => [t.kind, t.text, t.replaces]), [["pr_body", "Retries three times.", "Retries forever."]]);
	});

	it("reads a script that Python takes from standard input without a dash", () => {
		const command = `payload=$(mktemp) && python3 <<'PY'\nimport json\njson.dump({"title": "Retries never stop"}, open("/tmp/t.json", "w"))\nPY\nmcporter call linear save_issue --args "$(cat /tmp/t.json)"`;
		assert.deepEqual(texts(bash(command)).map((t) => t.kind), ["ticket_title"]);
		assert.deepEqual(readShellCommand(`python3 tool.py <<'EOF'\n{"title": "Not a script"}\nEOF`).writes, []);
	});

	it("gives each passage the file named before it, so an edit of a code file is not prose", () => {
		const script = `python3 - <<'PY'\nfor p, a, b in []: pass\np = 'docs/retries.md'\ns = open(p).read().replace("Retries forever.", "Retries three times.")\np = 'src/retry.go'\ns = open(p).read().replace("// retries forever", "// Retries three times before it gives up.")\nPY`;
		assert.deepEqual(texts(bash(script)).map((t) => [t.path, t.text]), [["docs/retries.md", "Retries three times."]]);
	});

	it("skips a replacement that is code", () => {
		const script = `python3 - <<'PY'\np = 'README.md'\ns = open(p).read().replace("x", "func main() {\\n\\treturn\\n}")\nPY`;
		assert.deepEqual(texts(bash(script)), []);
	});

	it("keeps a draft that a later script edits, and drops one that a script rewrites whole", () => {
		const draft = exchange("write", { file_path: "/tmp/pr/body.md", content: PROSE });
		const edit = bash(`python3 - <<'PY'\np = '/tmp/pr/body.md'\ns = open(p).read()\nold = """three attempts"""\nnew = """four attempts"""\nopen(p, "w").write(s.replace(old, new))\nPY`);
		const rewrite = bash(`python3 - <<'PY'\nopen('/tmp/pr/body.md', 'w').write("""${PROSE} It also logs each attempt.""")\nPY`);
		const send = bash(`gh pr edit 4 --body-file /tmp/pr/body.md`);
		assert.deepEqual(texts(draft, edit, send).map((t) => [t.kind, t.via]), [["pr_body", "file_write"], ["pr_body", "script_literal"]]);
		assert.deepEqual(texts(draft, rewrite, send).map((t) => [t.kind, t.via]), [["document", "file_write"], ["pr_body", "script_literal"]]);
	});

	it("writes nothing for a script with no prose and no target", () => {
		assert.deepEqual(texts(bash(`python3 - <<'PY'\nprint(sum(range(10)))\nPY`)), []);
	});
});

describe("isProseLike and docRole", () => {
	it("tells prose from JSON and scripts", () => {
		assert.equal(isProseLike(PROSE), true);
		assert.equal(isProseLike(`{"title":"x"}`), false);
		assert.equal(isProseLike("#!/bin/sh\necho hi"), false);
		assert.equal(isProseLike("one line"), false);
	});

	it("names a document's role from its path", () => {
		assert.equal(docRole("/repo/skills/x/SKILL.md"), "skill");
		assert.equal(docRole("/repo/AGENTS.md"), "agent_instructions");
		assert.equal(docRole("/home/u/.claude/projects/p/memory/fact.md"), "memory");
		assert.equal(docRole("memory/fact.md"), "memory");
		assert.equal(docRole(".claude/plans/next.md"), "plan");
		assert.equal(docRole(".claude/rules/style.md"), "agent_instructions");
		assert.equal(docRole("$D/body.md"), "scratch");
		assert.equal(docRole("/repo/notes/today.txt"), "other");
	});
});

describe("corpus output", () => {
	it("plans with the session's own config, not the defaults", () => {
		const messages = exchange("parent_report", { status: "progress", text: "Opened the pull request for the retry fix." });
		const ctx = (config: Record<string, unknown>) => ({ sessionId: "s1", messages, allNodes: [], ownNodes: [], dependencyNodes: {}, config }) as unknown as Parameters<typeof writingTurnsAnalyzer.plan>[0];
		assert.equal((writingTurnsAnalyzer.plan(ctx({ ...DEFAULT_WRITING_TURNS_CONFIG })) as unknown[]).length, 1);
		assert.equal((writingTurnsAnalyzer.plan(ctx({ ...DEFAULT_WRITING_TURNS_CONFIG, includeAgentAudience: false })) as unknown[]).length, 0);
	});

	it("keeps the node with the larger id when two nodes of a text share a creation time", async () => {
		const [text] = texts(exchange("card_post", { title: "Ship it?" }));
		const node = (id: string, content: WritingText): AnalysisNodeRow => ({ id, node_kind: "metric", content_json: JSON.stringify(content), created_at: "2026-10-01T10:00:00.000Z" }) as AnalysisNodeRow;
		const revised = { ...text!, text: "Ship it now?" };
		for (const nodes of [[node("n1", text!), node("n2", revised)], [node("n2", revised), node("n1", text!)]]) {
			const ctx = { options: {}, ownNodes: Promise.resolve(nodes) } as unknown as AnalyzerOutputContext;
			const [artifact] = await writingTurnsAnalyzer.outputs![0]!.render(ctx);
			assert.deepEqual(artifact!.content.split("\n").filter(Boolean).map((l) => (JSON.parse(l) as WritingText).text), ["Ship it now?"]);
		}
	});

	it("leaves a text with no timestamp out of every dated read, and keeps it in an undated one", async () => {
		const [text] = texts(exchange("card_post", { title: "Ship it?" }));
		const undated = { ...text!, timestamp: null };
		const node: AnalysisNodeRow = { id: "n1", node_kind: "metric", content_json: JSON.stringify(undated), created_at: "2026-10-01T10:00:00.000Z" } as AnalysisNodeRow;
		for (const [options, kept] of [[{}, 1], [{ since: "2026-01-01" }, 0], [{ until: "2026-12-31" }, 0]] as const) {
			const ctx = { options, ownNodes: Promise.resolve([node]) } as unknown as AnalyzerOutputContext;
			const [artifact] = await writingTurnsAnalyzer.outputs![0]!.render(ctx);
			assert.equal(artifact!.content.split("\n").filter(Boolean).length, kept, JSON.stringify(options));
		}
	});

	it("skips error nodes and still writes the texts", async () => {
		const [text] = texts(exchange("card_post", { title: "Ship it?" }));
		const node = (kind: string, content: unknown): AnalysisNodeRow => ({ node_kind: kind, content_json: JSON.stringify(content), created_at: "2026-10-01T10:00:00.000Z" }) as AnalysisNodeRow;
		const ctx = { options: {}, ownNodes: Promise.resolve([node("error", { error: "the text left the transcript" }), node("metric", text)]) } as unknown as AnalyzerOutputContext;
		const [artifact] = await writingTurnsAnalyzer.outputs![0]!.render(ctx);
		assert.deepEqual(artifact!.content.split("\n").filter(Boolean).map((l) => (JSON.parse(l) as WritingText).text_id), [text!.text_id]);
	});
});
