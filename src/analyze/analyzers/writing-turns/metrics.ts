import type { MetricDefinition } from "../../metrics/types.js";
import { LIMIT_CALL_ID, LIMIT_HARNESS } from "../../metrics/limits.js";

export const metrics: MetricDefinition[] = [
	{
		id: "writing-turns.text",
		name: "Text written for a reader",
		definition:
			"A text a model wrote through a tool for someone to read later, with the kind of text it is, who reads it, the call that wrote it and the model that wrote it. Chat replies, command output and code are not texts.",
		measurement: "rule-based",
		unit: "texts per session",
		denominator: "sessions, or tool calls for the share of calls that write for a reader",
		values: [
			{ value: "pr_title", meaning: "The title of a pull request a call opened or edited." },
			{ value: "pr_body", meaning: "The description of a pull request a call opened or edited." },
			{ value: "pr_comment", meaning: "A comment on a pull request, or on a line of its diff." },
			{ value: "pr_review", meaning: "The body of a pull request review." },
			{ value: "issue_title", meaning: "The title of a forge issue." },
			{ value: "issue_body", meaning: "The description of a forge issue." },
			{ value: "issue_comment", meaning: "A comment on a forge issue, or one the REST API files under an issue number." },
			{ value: "release_title", meaning: "The title of a release." },
			{ value: "release_notes", meaning: "The notes of a release." },
			{ value: "commit_message", meaning: "A commit message, or the subject and body of a merge commit." },
			{ value: "ticket_title", meaning: "The title of a tracker ticket." },
			{ value: "ticket_body", meaning: "The description of a tracker ticket." },
			{ value: "ticket_comment", meaning: "A comment on a tracker ticket." },
			{ value: "card", meaning: "A decision card for a person: its title, text, recommendation, options, or a close note." },
			{ value: "card_feedback", meaning: "Feedback an agent sends about the triage of its card." },
			{ value: "slack_message", meaning: "A chat message sent to a Slack channel or thread." },
			{ value: "question", meaning: "A question the agent asks the person, with its options." },
			{ value: "plan", meaning: "A plan the agent presents for approval." },
			{ value: "notification", meaning: "A push notification." },
			{ value: "document", meaning: "A Markdown, text or HTML file, or a draft written to a temporary file and never sent." },
			{ value: "agent_knowledge", meaning: "The note an agent leaves on its own record for a person who later decides whether to resume it." },
			{ value: "agent_message", meaning: "A message to another agent: a report to a parent, or a message to a child or a peer." },
			{ value: "agent_brief", meaning: "The task an agent writes for a subagent it starts." },
		],
		limitations: [
			"A text sent by a command form the rules do not read is not seen: a file built from `echo` lines, a body rewritten by `sed` before it is sent, a body a `gh` extension sends.",
			"A file's kind is the kind of the first later call that sends it. A draft sent by a later session, or by a command the rules do not read, counts as a document.",
			"An edit records the new passage and the passage it replaced, never the whole file after the edit.",
			"A text written twice, such as a retried call or a repeated report, is two texts. The corpus output drops exact repeats within a session unless its `distinct` option is `false`.",
			"The model is the one the transcript records for the message, which may be a router tier rather than the serving model.",
			LIMIT_CALL_ID,
			LIMIT_HARNESS,
		],
	},
];
