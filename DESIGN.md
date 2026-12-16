# pi-prospector — Design & Concepts

This document is the orientation guide for anyone — human or AI agent — who is
new to this repository. It explains **what the system is for** and **why it is
built the way it is**, and it fixes a **ubiquitous language**: a small set of
terms that mean exactly one thing throughout the code, the database, the
commands, and any conversation about the project. When you read or write code
here, use these words with these meanings. When a term in this glossary appears
in a discussion, assume the precise definition below — not its everyday sense.

This is a conceptual guide. It deliberately contains no file paths, function
names, table definitions, or code. Those change; the concepts and the reasons
for them are what must stay stable.

---

## 1. Purpose

People spend hours working with coding agents. Those conversations are a
goldmine of signal about where the agent's standing instructions, documentation,
tools, and skills fall short: every time the user has to correct the agent,
re-explain context, or watch it waste effort, that friction is evidence of a
fixable gap.

pi-prospector mines that history. It reads the local record of past agent
**sessions**, looks for moments of **friction**, and turns recurring patterns
into concrete, reviewable **proposals** — suggested edits to the artifacts that
steer future agent behaviour (standing instruction files, skills, tool
descriptions, configuration, and similar). The human stays in control: the
system proposes, ranks, and explains; it never edits those artifacts on
its own.

The guiding intent behind every design choice is **trust through traceability
and cheap recomputation**. A proposal is only worth acting on if you can see the
exact evidence that produced it, and the analysis is only sustainable if it can
be re-derived cheaply as the analysis logic improves — without paying again for
work that is already up to date, and without throwing away earlier conclusions
that someone may want to compare against.

---

## 2. Ubiquitous language

These are the load-bearing nouns and verbs of the system. They are listed in
roughly the order concepts build on one another.

### Conversation domain (the read-only input)

- **Session** — one recorded conversation between a user and a coding agent,
  from start to end. Sessions are the raw material. They are treated as
  **read-only**: the system observes them and never alters them. A session may
  carry a **session name** — the human-readable label its host records in the
  transcript (Pi's `session_info` record, Claude Code's AI title). It is
  captured at sync time for display only; it is never an input to identity or
  analysis.
- **Coding harness** (or **harness**) — which host produced a session: **Pi**,
  **Claude Code**, **Codex**, **OpenCode** or **Cline**. The sync layer records
  it as the session's **source** (`pi` | `claude` | `codex` | `opencode` |
  `cline`) from which store the session was discovered.
  It is a first-class attribute: filters (`--source`, the agent tool's
  `source`), per-harness statistics, and the token report's “Agent” dimension
  all read it, and a session whose source is absent or orphaned renders as
  **unknown** — never a silent default to one host name, because assigning a
  missing measurement a value it never had is the same lie as pricing an
  unpriced message at zero.
- **Session search**: a read over a session's messages that answers which
  sessions discuss a topic, then which of their messages do. A session's score
  is the sum of its best three message scores, where a message's score is the
  negated bm25 rank of the query in `messages_fts`. Summing a fixed number of
  messages stops a long session from ranking high on volume. The score is
  computed from the index at query time, and the read does not add a node or an edge.
  `prospect mcp` serves it to agents.
- **Data source** — an origin of session data. A harness is one. So is an
  extension that adds data of its own: `pi-subagents` writes a child run's
  session into a `run-N` directory and drops an artifact set beside the parent
  session, and those files belong to that extension, not to the harness.
  **Each source claims the file shapes it owns, and discovery claims nothing by
  extension.** Pi's session files are `<timestamp>_<uuid>.jsonl`; Claude Code's
  are `<uuid>.jsonl`; Codex's rollouts are `rollout-*.jsonl` under a
  `YYYY/MM/DD` tree; Cline's are `<id>/<id>.messages.json` (and a child
  agent's `<id>/<agent>.messages.json`) beside the session's manifest;
  OpenCode's are rows of the `session` table in `opencode.db`; a child run's session is the `session.jsonl` the extension
  names inside its run directory. Every other `.jsonl` in those trees belongs to
  whoever wrote it and is not a session: the RPC daemon's `out.jsonl` protocol
  stream, the extension's `*_transcript.jsonl` artifacts, Claude Code's
  `subagents/agent-*.jsonl` child transcripts and its `journal.jsonl` workflow
  logs. A file no source names is never read, never becomes a session, and is
  never reported as a broken one. A new origin means a new source with its own
  shapes, never a wider match on the existing ones.
- **Headerless session** — a Pi session file whose header line is missing, so its
  first line is an entry. Pi writes a session's header as the first line of its
  file, and writes the file's name, `<timestamp>_<uuid>.jsonl`, from the
  session's own id and start time, so the name is a record of both wherever the
  header has gone. Sync takes the id and the start time from the name and indexes
  the entries that remain; what only the header held (the working directory, the
  parent session, the tool manifest) stays unknown. The sync summary counts such a
  file under `headersRecovered` and reports no error for it. A file whose name
  carries no id (a child run's `session.jsonl`), whose first line is no entry, or
  whose header line carries no id is not a headerless session: it fails with the
  class `no-session-header`.
- **Session unit** — what one source discovers and the sync loop keeps one
  cursor for. For a file-based source it is a file. For a source whose host
  keeps many sessions in one database (OpenCode) it is one session in that
  database, addressed as `<database path>#<session id>`, and its modification
  time is the latest update to the session or anything it holds. The cursor's
  `last_line` counts whatever the source advances by: lines for a JSONL file,
  messages for a file the host rewrites whole (Cline), the creation time of the
  last settled message for a database (OpenCode).
- **Wire record**: one request or response body that a source recorded as it crossed the network, kept byte for byte beside the source's sessions. Unlike a transcript, which records what the harness wrote down, a wire record preserves what the session sent: the system prompt and tool definitions of each request, plus the cache markers and the provider's error body. The source keys each record by its session. Each record also has a **kind** (`request`, `response`, or the source's own name for a hop) and a **chain**, the successive versions of one growing body, such as the requests of one session to one endpoint.
- **Wire store**: the two tables that hold wire records (`wire_blocks`, `wire_records`). The store cuts a body at JSON member boundaries into pieces. Each large piece is a **block**, and the store keeps each block once under its SHA-256, whichever record includes it. The store keeps each record as its **layout**, the list of pieces that rebuild it. The layout records a difference from the earlier record of its chain: how many of that record's pieces it keeps at the start and at the end, and the new pieces between them. A coding agent resends the whole conversation on every turn, so a session of 2 MB requests stores each turn's new blocks and a short layout. Reading a record rebuilds the exact bytes and checks them against the SHA-256 kept with it. The store adds a body once per record id, so a sync that hands it the same record again doesn't add anything.
- **Twin**: a session from another source that recorded the same conversation, such as the local transcript of a session whose requests a gateway also logged. Sync finds a twin by a **twin key**: a tool-call id or a provider message id of 16 or more characters. The provider issues each one once, and both records repeat it. `twin_keys` maps each key to the sessions whose assistant messages carry it.
- **Secondary source**: a source whose adapter sets `secondary`, because it records sessions that a primary source may also hold. When a session it reads has a twin among the primary sessions, sync stores it as a **twin link** (`session_twins`), with its wire records and no copy of its messages. Sync drops a copy stored before its twin arrived once the twin is in the index, unless analysis output refers to it.
- **Twin index**: another prospector database, named in config `twinIndexes` and opened read-only. Its sessions count as primary when sync checks a secondary source's session for a twin.
- **Message** — a single entry within a session: something the user said, one of
  the agent's replies, the agent's private reasoning, or the result of a tool the
  agent ran. Messages carry metadata (timing, model, token usage, error flags).
- **Billed cost** — the dollar amount the host platform recorded for a single
  assistant message (`usage.cost.total` for Pi; `cost` on the message for
  OpenCode; `metrics.cost` for Cline; Claude Code and Codex record none). It is
  money and is never inferred: a message whose transcript recorded no cost — or
  whose cost total is zero, which Pi writes when it has not priced a message —
  carries **null**, never a synthetic 0, because a silent zero reads as
  "this was free" to every downstream consumer.
- **Turn** — the natural unit of one round of work, and where most friction is
  visible. A turn begins at a user message (the turn boundary) and spans
  *everything* the agent does in response — every assistant reply, its private
  reasoning, and every tool call and result — up to the next user message. A
  turn is therefore usually **many messages, not two**: a single request
  normally drives a loop of repeated assistant generations and tool calls before
  the next user message arrives. (The host platform also treats a few non-user
  entries — a bash execution, a branch or custom summary — as turn boundaries.)
  The per-turn analyzers are named `turn-pair-*` and the codebase calls this
  unit a "turn pair"; it is one turn, not a pair of turns.
- **Step** — one assistant generation within a turn: a single model response,
  possibly carrying tool calls. A turn is a sequence of one or more steps plus
  the tool results they trigger.
- **Tool call** — a single invocation of a tool by the agent within a step,
  carrying a name and arguments. Tool calls are the finest-grained unit of
  agent action; their sequence within a session is the **tool-call trajectory**.
- **Step batch** — the tool calls one step issued. Its size is how many calls
  the model asked for in one response. Claude Code writes one response as
  several rows that share a provider message id, so the step comes from that
  id and not from the row. The host may still run the calls one after another.
  The provider message id started a capture era: a Claude Code row synced
  before it was stored is a step of its own, and its batch size is unknown.
- **Shell statement** — one command a shell call runs, separated from the next
  by `&&`, `||`, `;`, a background `&`, or a newline. A pipeline is one
  statement that runs several programs. Packing statements into one shell call
  is the other way an agent batches work, beside a step batch.
- **Normalized arguments** — a canonical, comparison-ready representation of a
  tool call's arguments. For `bash` calls the `command` string is the normalized
  form (with known-flag prefixes stripped of values); for structured tools the
  relevant fields are extracted. Normalization makes "same call" detection robust
  against incidental differences.
- **Tool evidence** — the tool name, truncated arguments, and (for failed
  results) truncated error output for the tool calls within a turn, supplied to
  LLM analyzers alongside message text so proposals can be attributed to specific
  commands rather than paraphrased from user wording. The `turn-pair-core`
  builder extracts it deterministically under fixed caps (arguments and error
  head each truncated to a fixed length, at most eight calls surfaced per turn);
  those caps keep the derived prompts bounded so content-addressed identities
  stay reproducible. Two analyzers consume tool evidence: `turn-pair-llm` renders
  a `TOOL CALLS:` block into the classifier prompt, and `session-overview`
  appends a `tool=<name> args="…" err="…"` fragment to the per-pair digest line
  for high-signal or failing turns.
- **Tool inventory** — the set of tools a session *had available* but may never
  have invoked, recorded at the session level, as distinct from the **tool
  calls** (below, per-message) that were actually made. It carries **sizing
  metadata** (the character length of each tool's serialized definition) so the
  fixed prefix cost a never-called tool imposes on every turn of a session — re-
  billed as input or cache-write on the first request and as cacheRead
  thereafter — can be priced. The inventory is **not backfillable**: it is only
  ever captured from what the host persists at session start, so every session
  recorded without a manifest has no inventory and never will. That absence is
  therefore load-bearing and lived in the storage, not a convention:
  `sessions.tool_inventory` is `NULL` (never captured — **UNKNOWN**) either
  `"{\"tools\":[]}"` (captured and empty), or a populated inventory. A consumer
  must **skip** the UNKNOWN case — it must never read it as "no tools available".
  A tax computed against an assumed-empty inventory would be confidently wrong
  across all history and would look like a real number.
- **Per-bucket cost** — the billed dollar cost of a turn split by usage bucket
  (`input`, `output`, `cacheRead`, `cacheWrite`, and `total`), captured from the
  host's per-turn `cost` figure and retained in the message index alongside the
  token buckets. This is what lets cache-economy be priced in dollars — e.g. the
  cacheRead dollars of context re-read on later turns — rather than only in
  token-turns. Unlike the tool inventory, per-bucket cost **is** backfillable:
  it lives in the transcripts, so re-syncing a session recovers it.
- **Compaction boundary** — a point where the conversation history was
  summarised and truncated to fit the model's context. The system is aware of
  these so it does not mistake a summary for an ordinary message.

### Speech acts (the conversation domain)

Not every disagreement between a human and an agent is the same disagreement.
Most friction is about *method* — a wrong approach, a misused tool, a missed
instruction — and the correction machinery already names those. Two speech acts
say something sharper: the human disputes what the agent **stated**, and the
agent concedes that it was wrong. They are read separately because the pair
carries information neither one carries alone.

- **Rebuttal** — a user message that disputes whether something the assistant
  said is true ("that's wrong", "that flag doesn't exist", "the test didn't
  pass, it failed"). It is a dispute of a **claim**, not an instruction: an
  instruction ("use X instead", "I told you to use X") asks for different
  behaviour and leaves the assistant's stated fact unchallenged, while a
  rebuttal says that fact is false. The distinction is the whole point of the
  deterministic layer, and it is why an instruction never becomes a rebuttal.
  A rebuttal is the **user's** side of the signal. It is first marked as a
  deterministic **candidate** — the wording is cheap to match — and then judged
  by a model, because a pattern alone cannot always tell a dispute of fact from
  a dispute of method. Marking a candidate is not a finding: the deterministic
  layer proposes, the model disposes.
- **Apology** — an assistant response that concedes the assistant was wrong
  ("Sorry, my mistake — the flag is `--repo`"). It is the **assistant's** side
  of the same disagreement. An apology carries a **verbatim quote** validated
  as an exact substring of the response text, exactly like a surprise quote, so
  every apology traces back to the words that conceded. An apology with no
  preceding rebuttal marks an error the assistant caught itself; a rebuttal
  followed by an apology marks a claim the assistant made without checking it.
  An apology is not a **correction**: the user corrects the agent, the agent
  apologises, and the two never stand for the same act.

Both speech acts are read on either model path a classifier analyzer can take.
On the generative path the model fills a form, and an apology comes back with
the quote it copied from the response. On the decision-model path the same
question is asked of the model, and the apology's quote — which a decision
model cannot write, because it generates no text — is copied by a second
generative call, on the same rule as a surprise quote. A signal that only one
path could reach would vanish the moment a run chose the other.

### Analysis domain (the append-only output)

- **Analysis graph** — the entire body of derived analysis, layered on top of
  the conversation. It is a graph, not a tree, and it is **append-only**: once
  written, an analysis result is never edited or deleted.
- **Analysis node** (or just **node**) — one self-contained piece of derived
  analysis: a set of metrics for a turn, a classification of a turn, a
  session-level summary, or a recorded error. Every node states what it is
  about, what it was built from, and exactly which recipe produced it. A session
  with zero friction still produces a summary node carrying **positive signals**
  and, when warranted, **reinforcement proposals** — it is never invisible to
  the pipeline.
- **Node kind** — the category of a node's content. The kinds in use are
  **metric** (deterministic measurements of a turn or session), **classification**
  (a language-model judgement about a turn), **summary** (a session-level
  synthesis that carries proposals), **validation** (a replay test of a proposal
  against the turns it came from — see *Replay validation* below),
  **restatement** (whether a proposed rule is already in the instruction corpus
  — see *Restatement check* below), and **error**
  (a record that an analysis attempt failed). An error node's identity is its
  recipe plus the failure's message and timestamp, so every failure is a distinct,
  append-only record that never
  occupies the recipe identity reserved for a successful result. Failures stay
  visible and auditable, yet never mark a unit as done: the unit stays *missing*
  and is recomputed on the next scan that reaches it.
- **Output** — a file an analyzer can render from the finished graph, named and
  described by that analyzer and addressed as `analyzer:output`. An output is
  **not** a node: it produces an **artifact** (a filename, a media type, and
  text) and writes nothing back. Where a node is the durable record of what was
  found, an output is that record shaped for a person or for a tool that is not
  this one — a report, an export, a feed.
- **Artifact** — one rendered file produced by an output. Artifacts are
  disposable by design: they are re-rendered from scratch on every request and
  carry no identity, no lineage, and no place in the graph.
- **Edge** — a typed, directed relationship in the analysis graph. Edges are the
  **single source of truth** for relationships: there are no parent links or
  embedded references hidden inside nodes. Every connection between a node and
  anything else is an explicit edge with a named kind.
- **Edge kind** — the meaning of an edge. The kinds are:
  - **anchors** — “this node is *about* this part of the conversation” (a
    session or a specific message). Anchoring is how a proposal can be traced
    back to the exact words that justify it.
  - **consumes** — “this node was *built from* that node.” It records the inputs
    that fed an analysis.
  - **uses_prompt** — “this node was produced using that prompt.”
  - **uses_config** — “this node was produced under that configuration.”
  - **produces** — “this node yielded that proposal.”
  - **revises** — “this node is a newer-version alternative of that node,
    covering the same subject.” This is the backbone of lineage (below).
  - **mutes** — “this node's conclusion is silenced by that human assertion.” The
    edge reaches a *judgement* (a mute) from the analyzed conclusion it
    suppresses, so human input is traversable alongside everything else.
- **Anchor** — the conversation entity a node is about, reached via an *anchors*
  edge. A turn-level node anchors to its user message; a session-level node
  anchors to the session.

### Recipe, identity, and idempotency

- **Analyzer** — a named, self-describing unit of analysis logic. An analyzer
  declares what it is about, what other analyzers it depends on, the prompts and
  default configuration it uses, how to enumerate the work it could do, and how
  to perform one piece of that work. Analyzers are the only things that create
  nodes.
- **Analyzer version** — an analyzer's declared release, a `major.minor` pair
  owned by its author (third-party, out-of-tree analyzers declare it when they
  register). The version represents everything the author *ships*: the analysis
  logic, the default prompt, and the default model tier. Improving an analyzer
  means bumping the version — **major** for a change the author judges
  significant, **minor** for a small one. Prompt or default changes are folded
  into that one number; shipped defaults have no separate identity axis. A new
  version produces new nodes rather than overwriting old ones.
- **Config** — everything the *user* sets for an analyzer: thresholds and
  parameters, a prompt override, the tier→model mapping, and any model pin. The
  resolved model lives here. Config is content-addressed, so changing any of it
  yields a distinct config identity — but config changes are **never graded**
  major/minor; a different prompt or a different model "is just different."
- **Prompt** — a content-addressed piece of prompt text, recorded for provenance
  (which prompt produced a node). A prompt the analyzer *ships* is represented by
  its version, not by a separate identity axis; only a prompt the *user* overrides
  contributes to identity, as part of config.
- **Source set** — the exact collection of inputs a single piece of analysis
  draws on, reduced to a stable fingerprint. Two analyses over the same inputs
  share a source-set fingerprint; adding or changing inputs changes it. A
  consumer's source set references its upstream sources by their **output key**
  (below), so the consumer's identity folds in *what those sources concluded*,
  not merely that they exist.
- **Recipe** — the full description of *how a node came to be*: which analyzer,
  which version, which config, and which source set. The recipe is condensed
  into a single fingerprint called the **input key**.
- **Input key** — the content-addressed fingerprint of a recipe (analyzer +
  version + config + source set). It is the system's notion of identity for
  *whether work needs doing*: if a node with a given input key already exists,
  the work it represents is already done. An input key folds in only *inputs* —
  never the model's output — so the same recipe over the same sources always has
  the same input key.
- **Output key** — the content-addressed fingerprint of a node's *result*:
  `hash(input_key, content)`. It identifies a *specific output*. A downstream
  analyzer references its sources by their output key, so the whole graph is a
  Merkle DAG: identical inputs and outputs reproduce identical keys on any
  machine, after any wipe, and a stored key can be re-derived from content to
  **verify** the node. Because analysis is append-only, a different output is
  always a different node and therefore a different output key.
- **Idempotency** — the property that running analysis again produces no
  duplicate work and no changed results, because identity is the recipe. Re-running
  is always safe and usually a no-op.
- **Verification** — recomputing every node's output key from its stored content
  and confirming it matches, **and** validating every edge's referential
  integrity (each `consumes`/`revises` target resolves to a real output key, each
  `anchors`/`uses_*`/produces/contrasts_with/recalls target resolves to a real entity).
  Because identities are content-addressed, any drift reveals out-of-band
  tampering or corruption; because relationships live only in typed edges, a
  dangling edge is the one damage that content hashing cannot see — so it is
  checked here, or a broken evidence trail would certify clean. (`prospect verify`.)

### Running analysis

- **Plan** — an analyzer's enumeration of the discrete pieces of work it *could*
  do for a session (for example, “one piece of work per turn”). Planning does
  not perform analysis; it only describes the candidate units and their source
  sets.
- **Unit** — one planned piece of work: a source set plus where its result would
  anchor. A unit is the thing that does or does not yet have a corresponding
  node.
- **Subject** — what a unit is about, which stays the same while its inputs
  change: the unit's anchor, plus a subject the analyzer names when it plans
  several units on one anchor (a term, a pull request, a proposal). The source
  set is not the subject. A session-level unit that reads every message gets a
  new source set each time the session grows, yet it is still about the same
  session. An analyzer that names subjects on its units also reads the subject
  back from a node's content, so nodes written before subjects existed group
  the same way. Units of one plan that share an anchor and name no subject have
  no subject to tell them apart, and they keep the lineage of their source set.
- **Scan** — the act of comparing every planned unit against the existing graph
  and classifying it. Scanning is cheap (fingerprint lookups, no model calls)
  and is how the system decides what, if anything, needs doing. This replaces
  any notion of progress cursors or crash bookkeeping.
- **Unit status** — the result of classifying a unit during a scan:
  - **missing** — no *successful* node exists for this unit's source set. Either
    it has never been attempted, its inputs changed (the session grew, or an
    upstream conclusion moved), or prior attempts only produced error nodes
    (which carry a decoupled identity and never satisfy a recipe). Missing work
    is always done, even by a frugal run, with one exception: a unit whose
    subject holds a node of a newer analyzer version is not computed, because a
    downgrade never replaces a newer conclusion (see **Supersession**). When the
    subject already has a current node, the new node revises it.
  - **stale** — a node exists for this unit's source set but under a different
    recipe than the current one. Staleness carries its *reasons*: **major** or **minor** (the
    analyzer's version moved — graded by the author) and/or **config** (the
    user's setup changed — ungraded). A unit can be stale for several reasons at
    once.
  - **current** — a node already exists for the current recipe; nothing to do.
- **Run** — one execution of an analyzer over a session. A run records its own
  provenance (status, cost, tokens, how many nodes it produced, skipped, or
  revised) so that execution history is itself auditable.
- **Node cost** — the expense of computing one node, recorded on the node itself
  as execution provenance: the **wall-clock duration** (how long it actually took
  to produce, measured at the framework boundary around the analyzer call) and,
  for nodes that reached a language model, the LLM **token split** — input,
  cached input, and output token counts. The split is provider-priced, never
  inferred: a node that used no model — or a call whose provider did not report a
  split — carries nulls, not zeros, by the same rule as **Billed cost**. Node cost
  is deliberately **not part of identity**: it is incidental to the run, never a
  recipe input, so two otherwise-identical nodes computed at different speeds or
  prices still share an `input_key`/`output_key` and stay idempotent.
- **Analyze invocation** — one full `analyze` over many sessions. It keeps a
  completion record (`analyze_runs`): how many sessions it attempted, completed,
  and failed, plus node/proposal/cost tallies and representative errors. This is
  what makes a partial overlay legible — a run that stalled part-way is
  distinguishable from a corpus that genuinely had little to say. The record is
  created as `running` up front and finalized with real counts when the run
  returns.
- **Revise reasons** — what a run is allowed to recompute, beyond always filling
  *missing* work. A run with no reasons is frugal: it fills missing analysis and
  touches nothing that already has a node. The reasons widen that reach to
  recompute stale nodes too: **major** (the analyzer had a major version bump),
  **minor** (major *and* minor bumps), and **config** (the user's setup changed).
  Reasons are a *set*, not a ladder — `config` is orthogonal to the author's
  major/minor grade, so you choose any combination (major-plus-config, or
  everything). Recomputing records each result as a new version linked by a
  *revises* edge.
- **Supersession** — every node a run writes revises the current nodes of its
  subject: the stale predecessor with its source set, and any node drawn from
  older inputs. So a subject has one current node, whether its newest node came
  from a revise or from a session that grew. A plan that leaves a subject
  ambiguous (units sharing an anchor without naming a subject, or a subject
  whose current nodes include two from one run) gets no such edge, because
  nothing says which old node a new one replaces. A run never replaces a node
  of a newer analyzer version: a unit whose subject holds one is not computed,
  just as a downgrade grades no stale reason.
- **Selection versus recompute** — the reasons decide *which* out-of-date units a
  run touches; they never decide *what to recompute toward*. A selected unit is
  always recomputed to the **current recipe in full** — latest version, latest
  config, latest resolved model. The grade is a trigger, not a target: there is
  no recomputing to an intermediate state, so a unit revised for one reason
  absorbs every pending change for that same unit at once and you never get a
  half-updated node.
- **Revise filter** — a further narrowing of the selection: a stale unit is
  selected when its *prior* node's content matches every filter (for example,
  only the lexicon terms whose current verdict is `category=profanity`). When
  that node predates the current version, an earlier node of the same lineage
  can match instead. The latest node can lose the value the filter targets: the
  old version copied its own vocabulary into the node, and an intervening
  generation may already have moved the conclusion, so asking only the latest
  node would exclude exactly the units the bump can still move. A unit stale for
  `config` alone keeps the narrow selection, because the current version produced
  its latest node. It is selection, never recompute: a selected unit is still recomputed
  to the current recipe in full, a *missing* unit has no prior node and is always
  filled, and every unit the filter leaves out stays stale for a later, wider
  run. It exists for a version bump that can only change some conclusions — a
  category split in two can only move the verdicts filed under the old category —
  so the run pays for those and nothing else. The filter is run input, not
  config: it never enters a recipe, and the run records it beside its reasons.
- **Lineage** — the chain of versioned alternatives for one subject, connected by
  *revises* edges. A generation drawn from a shorter session is part of it. Because analysis is append-only, recomputing does not replace
  the old conclusion; it adds a newer one beside it, and both remain navigable
  “at the same level.” This is what lets you compare how analysis changed as the
  logic improved.
- **Current generation** — the live nodes no live node *revises*: the head of
  each lineage chain (the `current_nodes` view). Aggregate reads — `prospect
  stats`, `prospect nodes` and its counts — report the current generation, so
  a version bump *replaces* the old implementation's counts rather than adding
  to them; superseded generations are an explicit opt-in (`--all-versions`).
  Supersession is read from the *revises* edge the recomputation wrote, never
  inferred from the analyzer version (wrong after a downgrade) or `created_at`
  (wrong after a re-run of an older recipe). A retracted successor supersedes
  nothing, so its predecessor is current again; a live head whose predecessor
  was retracted is still current. Not to be confused with the **current** unit
  status, which is about a unit's recipe, not a node's place in its lineage.
- **Lineage repair** — the one-time pass that appends the *revises* edges a
  graph written before supersession lacks. It writes the edges supersession
  would have written: in each subject with more than one current node, the node
  of the newest analyzer version revises the others, and among nodes of one
  version the last written does. This reconstructs the write order once, from
  `created_at`; afterwards supersession is read from the edges, as everywhere
  else. The pass needs an analyzer's declared subjects, so it covers the
  analyzers a run registers. A run repairs an analyzer before it writes that
  analyzer's nodes, whichever command started it, and `prospect analyze`
  repairs every registered analyzer before it analyses anything. Each repair is
  recorded in `lineage_repairs` in the same transaction as its edges. An
  analyzer not loaded on a run is repaired by the first run that loads it, so
  an analyzer added later gets its record before its first node. The pass
  appends edges and changes no node. The fingerprint refuses to read an
  analyzer with nodes and no repair record, because its counts could still
  hold two generations of one session.

### Trajectory analysis (deterministic, session-level)

Beyond per-turn friction, the agent's **tool-call trajectory** carries patterns
that have no verbal marker and no error flag: the same call repeated without
change, a read-only poll waiting for external state, an action undone and
redone, or a mutating command that fails on a missing precondition. These
patterns are invisible to the turn-pair metrics because they span multiple
turns and live in the *sequence* of actions, not in a single response. The
trajectory analyzer is deterministic and session-anchored: it reads the full
ordered stream of tool calls and emits **trajectory signal** nodes that
contribute to the session's friction score and surface in the digest.

- **Trajectory signal** — a deterministic, session-level detection of a
  problematic tool-call pattern (stuck-loop, polling-loop, oscillation,
  pre-flight gap, or no-effect edit). Each signal carries the pattern name, the tool(s) involved,
  the count of repetitions, the message ids that participate, and a
  normalised argument fingerprint. Trajectory signals are node kind **metric**
  (deterministic measurement of a session) and anchor to the session.
- **Stuck-loop** — the same tool with near-identical normalised arguments
  invoked **N** or more times without an intervening success or state change.
  A stuck-loop indicates the agent is retrying without adaptation. Threshold
  `stuckLoopMin` (default 3) configures the minimum repetition count.
- **Polling-loop** — a read-only command (`gh pr view`, `gh run list`, `git
  status`, etc.) repeated while the agent waits for an external state change.
  A polling-loop is a specialisation of stuck-loop where the tool is
  read-only. Threshold `pollingLoopMin` (default 3) configures the minimum
  repetition count.
- **Oscillation** — an action followed later by its inverse on the same
  target (push commit A then push old-sha to the same ref; checkout `x` then
  checkout `y` then checkout `x`; create then delete). Oscillation detection
  looks for reversal within a sliding window. Threshold
  `oscillationWindow` (default 10 tool calls) configures how far apart two
  opposite actions can be and still count as oscillation.
- **Pre-flight gap** — a mutating command that fails on a missing
  precondition that an earlier command in the session could have established
  (e.g. `mv` into a non-existent directory, `git push` of an unpushed
  branch). Pre-flight gaps signal that the agent acted without checking or
  establishing prerequisites.
- **No-effect edit** — an edit the tool reported as successful that replaced a
  string with itself: an edit tool's old text byte-identical to its new text,
  or a `sed -i` substitution of a literal with itself. Nothing changed, yet no
  error exists for failure analysis to match and the turn reads as productive,
  so the call's own arguments are the only evidence. Byte-identical, not
  "identical after trimming": an indentation or trailing-newline change is a
  real edit. A no-effect edit is not progress, so a run of them on one file is
  also a stuck-loop. An edit the tool *rejected* for the same reason is a tool
  failure, classified by failure analysis, not a trajectory signal.
- **Repetition collapse** — the within-step twin of a stuck-loop: one **step**
  whose own reasoning or answer repeats a phrase or a sub-word fragment until
  the generation ends. It is measured by two ratios that are each blind to the
  other's loops — the share of words inside a repeated word n-gram, and the
  longest run of one short character motif — and the step's score is the
  stronger of the two. Length is only a floor below which nothing is judged,
  never the trigger: most long steps are long analyses that do not repeat. A
  collapsed step that produced no answer and no tool call is **undelivered**,
  billed in full for nothing, and that is a routing signal: it earns a
  proposal against model configuration and escalates its turn in
  routing-opportunity. The node records the repeating motif, never the looping
  text.

### Navigation analysis (deterministic, session-level)

A trajectory signal reads the *order* of calls. Navigation analysis adds the
*structure* those calls move through: the repository as a tree of directory ↦
file ↦ block. Graphectory (Chen et al., 2026) names the localization
inefficiencies that appear as mismatches between temporal and structural order,
and they are invisible elsewhere — every read succeeds, none errors, and none
repeats consecutively enough to be a stuck-loop. The navigation analyzer is
deterministic and session-anchored; it reconstructs the structure offline from
the stored transcript (it does not build the full Graphectory graph, and it does
not intervene live — see *Boundaries*).

- **Navigation view** — one tool call's look at a structural region: a
  directory (a listing or a search over it), a whole file, or a **block** (a
  bounded line range of a file, e.g. a read with offset/limit). Edits are
  tracked alongside views because they end a search; every other call is not
  navigation.
- **Structural level** — a view's depth in the tree: path segments below the
  repository root, plus one for a block. Transcripts do not record the working
  directory, so absolute paths are made relative to the root they share, aligned
  with the relative paths the session also used; only depth *differences* matter.
- **Structural region** — what two views must share to be "the same place": one
  directory, or overlapping line ranges of one file (a whole file overlaps every
  slice of itself).
- **Scroll** — consecutive bounded slices of one file that overlap each other
  (by at least `scrollOverlap` of the shorter slice) without repeating: paging
  around a point instead of reading its enclosing unit. Disjoint pagination is
  not scrolling.
- **ZoomOut** — deep → shallow → deep with no edit between: a view climbs at
  least `zoomOutDepthDelta` levels back up the branch just explored, then a later
  view descends as far again.
- **OverlyDeepZoom** — an uninterrupted run of at least `viewOnlyRunLen` views of
  one path that is never edited afterwards (nor, for a directory, anything under
  it). Only sessions that edit something are judged; a read-only session was not
  trying to patch.
- **RepeatedView** — returning to a structural region after leaving it, at least
  `structuralRevisitMin` times. Re-reading a file right after a *successful* edit
  to it is verification and does not count; after a *failed* edit it does.
- **Structural-edge count (SEC)** — the number of viewed regions whose nearest
  viewed ancestor was also viewed: how much of the navigation was descent along
  the tree rather than jumps across it.
- **Structural breadth (SB)** — the most viewed regions hanging directly under
  one viewed region. SB > 1 means the agent explored more than one sibling before
  converging.

### Time analysis (deterministic, session-level)

Every other lens counts turns, tokens, or friction. Time analysis reads the
clock: the host records when each tool call was issued and when its result
arrived, and those two timestamps are the call's duration. Nothing is
estimated.

- **Timed call** — a tool call whose issuing message and result both carry a
  timestamp, with the result not earlier than the call. Any other call is
  **untimed** and is counted as such, never as zero seconds, because a silent
  zero reads as "this was instant".
- **Command family** — the group a call's seconds are summed under: a shell
  call's leading command words (after a leading `cd`, environment
  assignments, and a `timeout` wrapper), or a non-shell tool's name.
- **Active time** — the union of every timed call's span and every gap
  between messages up to an idle cap. A longer gap is the operator away, so
  only the cap counts; a gap a call spans stays active, because the call was
  running.
- **In-call wait** — a shell call that blocks inside one invocation: a loop
  that sleeps, a long `sleep`, or a blocking watcher. A polling-loop is the
  same wait spread over repeated calls; an in-call wait is invisible to it.
- **Harness timeout** — a call whose result says the harness stopped waiting
  for it. The agent sat out the whole tool timeout before learning the command
  was still running.
- **Self-matching wait** — a wait loop whose `pgrep -f` or `ps | grep`
  pattern also matches the shell running the loop, so the loop cannot see the
  process it waits on exit. Syntax only nominates a candidate. The loop counts
  as confirmed when it ran to its own bound or to a harness timeout, since a
  loop that broke out early did see its target exit.
- **Background call** — a call the host ran away from: it returns at once, so
  the transcript's tool result for it is an acknowledgement, not the end of the
  work. The real end is a separate record the host writes when the task
  finishes, naming the backgrounded call's tool-use id. The two are joined on
  that id, which is the host's own id for the call, so the join is exact
  rather than positional. A background call with no completion record is
  **untimed background**: its duration is unknown, never zero.
- **Hidden exit code** — a call the host reported as successful whose output
  says the work failed. A command behind a pipe returns the pipe's status, so
  `cmd 2>&1 | tail -40` exits 0 when `cmd` fails; only the output shows it.
  The detector matches a *failure marker* in the output of a call whose result
  is not an error — a call the host already flagged is the failure analysis's
  finding, not this one's. Each marker is a test runner's own way of saying it
  failed; a generic "error" would match every log line ever printed.
- **Phase span** — the stretch between two markers in the work. **Start to
  first commit** is everything the agent did before it first committed; a
  **commit preparation** is from the moment it began assembling a commit (its
  first full test run, `git add`, a review, or a PR skill, whichever came
  first after the previous commit) to the commit itself. A session that never
  committed has a start-to-first-commit span that ends at the session's end,
  and says so.
- **Skill span** — the stretch a skill occupied the agent. It opens at the
  `Skill` call and closes at the next `Skill` call or at the end of the turn,
  whichever comes first; a pull-request skill closes at its successful
  `gh pr create` instead, because that is where the skill's work ended.
  Nested skills do not double-count: a `Skill` call inside an open span closes
  the outer span rather than opening an overlapping one.

Every span reports the same three things, so spans can be compared: minutes,
turns, and tokens. Tokens are unknown, never zero, when the transcript
recorded no usage for the window. A turn counts when the span reaches into it:
a span that opens in the middle of a turn still counts that turn, because the
work the agent did in it belongs to the turn.

Background work is measured, not skipped: a call the host ran in the background
is joined to the record of its completion, so it times as the work it actually
was rather than as the acknowledgement it returned.

### Failure analysis (deterministic, session-level)

A trajectory signal is a pattern in what the agent *did*. This is the other
half: what simply **failed**. Two things fail, and they are not the same thing.

- **Tool failure** — the agent asked for a well-formed action and the tool
  itself refused or errored. This has always been visible: the transcript
  records the result and flags it as an error.
- **Turn failure** — the agent's own generation never produced a usable result,
  so no tool was ever reached. The provider refused the call, the connection
  dropped mid-stream, the model emitted a tool call the host could not parse, the
  context ceiling was hit. A turn failure is the most expensive kind of friction
  there is — the tokens were billed and nothing came back — and it is also the
  quietest: with no tool call to record, the turn reads as an ordinary short
  reply. It was invisible until ingest kept the host's stop reason and error
  text, which is why the corpus looked healthier than it was.

Both are read from the same **action stream** — the session's tool calls paired
with their results by the provider's tool-call id, alongside the generations
that failed. One reconstruction serves every analyzer that needs it, so
"the third call" and "that call failed" mean the same thing everywhere. Pairing
by *position* instead, as an earlier version did, mis-attributed every error in
any session where one step issued several calls.

A session indexed before sync stored the provider's call id holds calls without
an id, next to results that have one. The pairing then falls back to the tool
name and the order of the calls. A result pairs with the earliest waiting call
of the same tool. Without the fallback every such call reads as unanswered, so
the session looks free of tool failures and every outcome-based analyzer sees
only silence. The coverage rule below exists to prevent that mistake, a silent
zero from an unpaired stream.

- **Failure class** — the curated category a failure falls into: rate limit,
  transport failure, provider server error, malformed tool call, context
  ceiling, authentication, quota, model unavailable, abort; and on the tool side
  invalid input, no-effect edit, edit-anchor miss, script error, guardrail block,
  tool-or-command not found, path not found, permission denied, remote rate
  limit, unavailable backing service, timeout, a command that reported its own
  error, and a non-zero exit used as a signal. A class is decided by matching a
  hand-written catalogue. Anything that matches nothing is **unclassified** — a
  real answer, and the honest measure of the catalogue's gaps, where forcing a
  poor fit would hide them. It is what the catalogue is *for*: the first run over
  a real corpus left a third of failures unnamed, and profiling that residual is
  what produced most of the classes above.
- **Classifying from the call** — some failures leave no evidence in the result
  at all. A `grep` that finds nothing exits non-zero and prints *nothing*; the
  only way to know what happened is to look at what was asked for. So a class may
  match on the invocation as well as on the result. Such a class sits late in the
  catalogue, so a command that *did* report a real error is named by that error
  first.
- **Exit status as a signal** — a non-zero exit that is a normal answer rather
  than a failure: `grep` found nothing, `diff` found a difference, `test`
  evaluated false. The harness marks it as an error and the agent re-plans around
  a non-problem. It is the single largest tool-side class on a real corpus, and
  the remedy is a standing instruction, because the shell will never say so
  itself.
- **Not-a-failure classes** — an operator **abort**, and a poll of an unfinished
  **background task**. Both arrive flagged as errors and neither is a defect.
  They are counted, so every rate in the session keeps an honest denominator, and
  never proposed on.
- **Cause label** — the short, fixed description of *which* matcher fired. The
  label is what goes into the graph; the matched error text never does. Host
  error text quotes account names, organisation names, provider slugs, and
  request ids, and the analysis graph is durable and widely readable — the same
  reasoning that makes `secret-leak` store a redacted preview rather than the
  secret. Alongside the label sits a digest of the normalised text, so two
  occurrences of one failure count as one cause seen twice while genuinely
  different errors stay apart, and neither is readable. When the result said
  nothing at all, the *command* is fingerprinted in its place — hashed, never
  stored, exactly like the error text it stands in for. Causes are merged by
  label when a proposal quotes them: the fingerprint is identity, not something
  a reader needs to see repeated.
- **Remedy** — what a failure class is fixed by, written down in the catalogue
  beside it. Every class has one that requires installing nothing.
- **Extension candidate** — a published package that addresses a class, listed
  in the catalogue with the version and licence that were checked against the
  registry when it was curated. **Package names are only ever read from this
  catalogue.** A language model asked to name a package will produce one that
  sounds right, and recommending a package that does not exist is a supply-chain
  hazard rather than a bad suggestion — so the synthesiser may only repeat a
  package the deterministic layer already named for it.
- **Extension proposal** — a proposal whose *target* is an extension: the thing
  to change is the set of installed packages, not a file. Nothing is ever
  installed; the proposal is a pointer with the measurement behind it. A class
  whose candidates are all installed already falls back to the package-free
  remedy, because recommending what the operator installed last week says the
  analysis did not look. What is installed is therefore part of the analyzer's
  **config** identity: installing a recommended extension marks the conclusions
  drawn before it stale for the `config` reason.

Not every failure is a defect. An **abort** is the operator stopping the agent;
it is counted, so the other rates have an honest denominator, and never proposed
on.

Failure counts are stated with their **coverage**. A session indexed before the
stop reason was captured cannot show a failed generation at all, so its count is
reported as *unknown* rather than as zero — a silent zero would read as a clean
session, which is precisely the mistake that hid this class in the first place.
Costs follow the same rule as everywhere else: an unpriced failure contributes
nothing, and a total that omits unpriced failures says so.

### Decode collapse (deterministic, corpus-calibrated)

A generation can fail without any failure being recorded: the provider returns
a normal stop, and the text is not language. It is corrupt from its first token
to its last — real words and code fragments in an order that means nothing,
often leaking the chat template's own control tokens — and usually a large
reasoning block with an empty answer. The tokens are billed and no work comes
back. It carries no error text for the failure catalogue to match, it is mostly
Latin by letter count so a script check passes it, and it never repeats so a
repetition check passes it. It is the opposite degeneration to **repetition
collapse**: a loop scores low perplexity by construction and garbage never
repeats, so each detector is blind to the other's shape.

- **Document** — one scoreable piece of an assistant message: its reasoning, or
  its answer text, each judged separately.
- **Perplexity** — how improbable a document is under a language model. Scored
  per line and summarised by the **median**, so a coherent turn quoting one
  foreign block reads as the coherent turn it is.
- **Reference corpus** — the sessions the language model is trained and
  calibrated on: the *earliest* sessions of the index, up to a cap. Earliest, so
  that once the corpus outgrows the cap a newly synced session changes nothing
  about the reference, and every existing conclusion stays current. Each
  reference session is folded into every scored session's **source set** by the
  fingerprint of its content, exactly like a contrast sibling.
- **Cross-session filter** — before training, a reference document whose share of
  word shingles also seen in some *other* session is too low is kept out of
  training and calibration. Collapsed output is novel everywhere and shares
  nothing; ordinary technical language repeats across sessions. It needs no
  labels.
- **Held-out calibration** — some reference sessions are held out of training and
  scored; the **threshold** sits above their maximum. The threshold is a
  property of the corpus and is derived, never configured as a perplexity.
- **Self-exclusion** — a session is always scored by a model that never saw it:
  its own training counts are subtracted and its own held-out documents are left
  out of its threshold. A model that scores a document it trained on has
  memorised it and reports collapse as ordinary text.

A corpus too small to train on yields an **unknown** collapse count, never zero,
by the same coverage rule as failure counts. The threshold is a **ranking aid**:
the conclusion always carries the highest-scoring documents, so a person can
confirm the tail — a label set built from the detector's own ranking would make
any recall figure circular.

### Learned frustration lexicon (corpus-scoped)

Friction is often stated in words, and the shipped correction patterns are
English. A user writing `putain, c'est encore faux`, `не то`, or `🤬` produces no
verbal signal at all, so their friction is invisible unless it happens to leave a
non-verbal trace. Rather than ship more languages — an unbounded, always-partial
list — the system **learns the vocabulary from the corpus**.

- **Lexicon term** — one normalised word or emoji, judged once for the entire
  corpus. A term's verdict carries a **polarity** (*frustration*, *praise*, or
  *neutral*), a **category** (profanity, insult, negation, correction,
  repetition, urgency, confusion, dissatisfaction, praise), a language, a
  confidence, and a rationale. An *insult* names or demeans the assistant or its
  work; *profanity* is swearing that names no one, and a word that is both is an
  insult. Praise is collected alongside frustration because it feeds
  reinforcement proposals.
- **Frustration lexicon** — the body of those verdicts. It is **derived analysis,
  not configuration**: config is what the *user* sets, and a learned vocabulary is
  something the system concludes. Keeping it in nodes is what makes it traceable
  (a proposal can be walked back to the word and the turn that justified it),
  versionable (improving the judgement is an ordinary version bump, with the old
  verdict preserved beside the new one by a *revises* edge), and free of side
  state.
- **Term source ref** — a source of kind `term` whose id is the word itself
  rather than a row id. This is what makes the lexicon corpus-scoped: identity
  folds in the analyzer, its version, its config, and its source set, so the same
  word yields the same **input key** in every session.
- **The graph is the cache.** Because `input_key` is unique across the whole
  analysis graph, an already-judged word is classified `current` by the ordinary
  scan and skipped. The first session to nominate a word pays one cheap model
  call; every later session in the corpus reuses that verdict for nothing. There
  is no dictionary table, no cursor, and no state outside the graph — the
  existing content-addressed identity *is* the cache, and it required no new
  machinery to become one.
- **Corpus-scoped analyzer** — an analyzer whose subject belongs to the corpus
  rather than to one session, and which therefore reads a declared dependency's
  nodes across all sessions. Dependency-scoped visibility still holds: only the
  *session* scope is lifted, never the dependency scope.
- **Phrase** — one normalised two-word entry (`laisse tomber`, `trop lent`),
  nominated from adjacent tokens within a single sentence segment, judged once
  for the whole corpus exactly like any other term, and matched at turn level by
  a windowed n-gram compare over the same segmentation nomination used. A
  phrase's source ref stays `{kind: "term", id: "laisse tomber"}` — a phrase is
  just a longer corpus-keyed subject, so it inherits the lexicon's cache,
  lineage, and prompt envelope unchanged; nomination changing (not adjudication)
  is what alters what gets judged.
  A first attempt (#40) judged *every* adjacent pair uncapped and was removed:
  over a real corpus such pairs were 84% of all adjudications and 75% of all hits
  while being overwhelmingly noise, because adjacent words in running prose are
  not idioms. Phrases return under a conservative mechanism: frequency-ranked
  bigrams under a deliberately tight per-session nomination cap, which spends the
  permanent verdict cache on repeated candidates instead of flooding it with
  every pair that ever occurred. Trigrams remain unbuilt until bigram
  adjudications prove clean enough to widen the window.
  When a term and an extending phrase both match one turn, both hits are emitted
  (existence stays additive) but weight follows **longest-match-preferred**: a
  shorter hit fully covered by longer matches carries weight 0, so overlapping
  spans are never counted twice toward ranking.
- **User dictionary** — words and phrases the user files under a category in
  `lexicon.dictionary`. It is configuration, not derived analysis, so it enters
  turn-frustration's config and a hit's recipe through it. `lexicon.mode` picks
  the hit sources: `model` (the learned lexicon, the default), `dictionary`
  (the user's entries only, and frustration-lexicon plans no unit), or `both`.
  Each lexicon hit records its **lexicon source**, `model` or `dictionary`. When
  both sources know a term, the user's entry takes precedence, because the user
  wrote it for their own corpus and a verdict judges the word in general. The
  model still judges that term in `both` mode, so frustration-lexicon's
  fingerprint does not depend on the dictionary and a removed entry falls back
  to a verdict already in the graph. Entries go through the turn tokeniser, so
  an entry matches what the same term would match had the model learned it, and
  a phrase can be of any length. The default mode adds no config field, so it
  leaves every existing fingerprint unchanged.
- **Nomination** — the deterministic first stage: tokenise a session's user
  messages and put forward the distinct terms worth judging, ranked by frequency
  and capped per session. Nomination is language-blind by design — no stopword
  list, no stemming, since either would quietly privilege the languages we
  happened to think of. Only *shape* is filtered: code, paths, URLs, and
  identifiers are not vocabulary.
- **Term specificity** — how much a term's presence tells you, measured as the
  share of the corpus's analysed turns that carry it. A word in nearly every turn
  cannot distinguish one turn from another, so it contributes no weight however
  often it appears. Specificity is 1 for a term no other turn carries, falls
  linearly to 0 at `DEFAULT_MAX_DOCUMENT_SHARE` (a tenth of the corpus by
  default), and stays 0 above it, and it is refused altogether below
  `MIN_DOCUMENTS`, where a share is noise.
  This replaces a hand-written function-word stoplist of English auxiliaries,
  negations, conjunctions and pronouns, which forced a listed term's verdict to
  *neutral* / *none* whatever the model answered. That list reached the right
  answer — `do`, `no`, `do not`, `never`, `cannot` and `still` had buried the real
  signal — by the wrong instrument: it could not reach any language but English,
  and it decided by spelling a property the corpus measures for itself. The terms
  above were not noise because they are English but because a large share of
  turns carries them, and that share is measurable for `do`, `putain`, and `まだ`
  alike. A verdict is now stored exactly as the model judged it, and the reading
  prices it, so the lexicon is language-blind end to end: nomination judges
  *shape*, the model judges *meaning*, and the corpus decides *background*.
  The price is applied when a number is computed, never stored in a hit node.
  A hit node is written once and reused while its source set and recipe hold, so
  a share frozen into it would keep pricing a word by the corpus as it stood when
  the word was first seen — `do` would cost nothing on a corpus of five turns and
  go on costing nothing after five thousand. Folding the share into the node's
  identity instead would re-identify every hit on every new session. So the share
  is a query (`termPrevalence`), evaluated per read, and a hit's stored `weight`
  is its *intrinsic* weight; a reader scales it (`pricedHits`).
  Pricing at zero is what removes a word, and a decay would not: a ranking totals
  each term's weight over the turns it fired on, so a small positive price still
  wins on volume — 250 turns at 0.4 beats 20 turns at 0.9.
- **Mute** — the operator's content-addressed judgement that a term is not a
  signal. It is external human input, never an analysis node, and it has two
  halves: a muted term stops *matching* new turns, and its existing hits stop
  *counting*. The hit nodes themselves stay in the graph as append-only
  lineage — the graph is never mutated — so the count is filtered at the point
  the number is computed, which makes unmuting symmetric: the term returns to
  the counts with nothing recomputed. A reader takes the hits at their
  *current* generation, because an unmute produces a new hit node and leaves
  the muted-era one live beside it, and a reader that took both would report
  the signal twice. Retracting the hit nodes themselves is a separate,
  deliberate act.
- **Hit** — one (turn, signal) pair: a node recording that a turn's user text
  carried a particular signal. Identity is the turn plus that one signal, which
  makes growth **purely additive** — learning a new word adds nodes to the turns
  containing it and disturbs nothing else in the corpus. A node holding *all* of a
  turn's matches would instead rewrite its own source set every time a word was
  learned, stranding its predecessor as neither revised nor superseded.
- **Text origin**: the label on a piece of user text that says who wrote it:
  `typed` (the person), `pasted`, `quoted`, `agent` (another agent wrote or
  relayed it), `notification` (the harness injected it), or `fork-copy` (a fork
  copied it from its parent session). Hosts file all of these under the user
  role, so a frustration word in a pasted log or a relayed prompt would
  otherwise count as the person's own. A turn-frustration hit records the origin of the text
  it matched and its occurrences per origin, so a report can count typed text
  only. The label is a property of the hit, never part of its identity: adding
  it left each hit's source set unchanged, and the occurrences per origin add
  up to the hit's count. The rules are in `src/analyze/text-origin.ts`. Text
  origin labels the spans inside a message. A turn-frustration hit also reads the
  **message origin** (below) of its turn: when that node is decided and is not
  `typed`, every occurrence in the message takes its label, so a brief an
  orchestrator wrote or a short terminal capture is not the person's words. A
  `typed` or undecided message keeps the span labels, because a typed message can
  hold a pasted block or a quoted line. The message-level rules (child agent,
  signature, pi entry, compaction) live only in `message-origin.ts`. The span
  labeller keeps `fork-copy`, which compares a turn with the parent session's turns.
- **Message origin**: the label on a whole user-role message that says who wrote
  it. There are four, a closed list. `typed` means the person composed or
  dictated the words. `pasted` means the person sent material they copied, such
  as a log, a terminal capture or a bare link, with few words of their own
  beside it. A paste with sentences beside it is not decided by its layout. Neither
  is a long run of short lines that reads as sentences, because a person who
  presses return often writes eight lines, and an agent's brief looks the same.
  Those messages are undecided and go to the decision model. `agent` means
  an agent or a script wrote it: a child agent's prompt, a brief an orchestrator wrote for a worker,
  a message relayed from a peer session, a one-shot probe (a prompt that tells the agent which tool to call or which exact command to run, and what to report). `notification` means
  the harness or an extension injected it: a monitor event, a task notification,
  a slash command with no arguments, a tool result filed under the user role.
  The `message-origin` analyzer writes one metric node per turn-starting message,
  with the message as its anchor. Text origin labels the spans inside a message and
  serves a frustration hit. Message origin labels the whole message and serves any
  analyzer that must count only what a person wrote. Both read the harness
  blocks that `text-origin.ts` knows, and a report joins a hit to its message's
  node through the message anchor, and turn-frustration records the node as an
  input by a `consumes` edge. The edge is a record and the hit's identity does not
  include the node, the way the lexicon verdict a hit copies is not part of it: a
  revised origin node reaches its hits when they are next recomputed, which a
  version bump forces, and a hit never becomes a second subject beside its
  predecessor.
  `turn-pair-core` reads the node too: a
  correction or a rebuttal candidate is something the person says to the agent,
  so a message decided as `agent`, `notification` or `pasted` has no correction
  and no rebuttal candidate, and the core node records the `origin` it read. The node is an input by a
  `consumes` edge and stays out of the source set, so a turn keeps its identity
  and `--revise minor` redraws it. Readers of frustration hits count the person's
  own words: a hit's weight is scaled by its typed share (`typed_count` of
  `count`), and a hit with no typed occurrence is dropped. A hit drawn before
  the origin fields existed is read as it always was.
  A revised origin node reaches its consumers when the consumer is next recomputed, which a
  version bump forces, and not before. Run the model pass over `message-origin` first and
  revise its consumers after it, so they read the final labels.
- **Relayed request**: the copy of a person's request that a workflow script
  relays, word for word, into a child session under a banner that says so. The
  origin is `notification`, by the rule `relayed-request`. The person typed those
  words once, in the parent session, where the parent's own node counts them as
  `typed`. A second `typed` label on the copy would count one request twice, and
  would credit the person with a message that reached the child as a machine's
  relay. The task text the same script computes at run time is `agent`, because
  the script wrote it.
- **Origin rule**: the test that decided a message's origin, such as
  `child-session`, `signature`, `tool-result` or `pasted-block`. Every node
  records its rule, so a reader can see why a message got its label. A strong
  rule decides. A message that matches none but carries a **weak sign** of
  machine authorship (an agent handle, the operator named in the third person,
  worker vocabulary) is **undecided**: the node says `decided: false` and keeps
  `typed` as a provisional label. When you configure the analyzer's `decisionModel`, a
  decision model reads only the undecided messages and decides them, and the node
  records its distribution. Rules run in a fixed order, and the first rule that
  matches decides.
- **Paralinguistic marker** — frustration carried by *form* rather than
  vocabulary: shouting, repeated punctuation, a held-down letter. These need
  neither a lexicon nor a language, and they exist so that a user whose words the
  lexicon has never seen is still legible.
- **Modulator** — a turn-level form feature that fires no hit of its own but
  *scales the weight* of the signals already present on that same turn. It is
  distinct from a signal: a signal exists on its own and produces a hit node; a
  modulator produces nothing when there is nothing to modulate, and only ever
  changes `weight` — feeding ranking, never existence. Node identity stays one
  node per (turn, signal). The first modulator is a lone exclamation mark: a
  single `!` carries no polarity (`great!` and `hi!` are not frustration), so it
  can never be a signal of its own, yet it amplifies whatever frustration the
  turn's words already express.

**The lexicon widens recall; it must never gate it.** Every path that detected
friction before it existed — tool failures, re-asking, empty replies, wasted
output, trajectory signals, the verbatim user-text snippet carried on *every*
digest line — keeps working untouched. A change that made any of them conditional
on lexicon coverage would be a recall regression, not a refinement.

Back-filling is explicit. When a session teaches the corpus a new word, turns in
*earlier* sessions containing that word have genuinely missing units — but those
sessions have been retired from the unanalysed queue, so an ordinary fill never
revisits them. Rather than mutate that queue as a side effect of analysis, a run
reports how many terms it learned and the user asks for a full plain fill. The
back-fill stays frugal: scanning is cheap, and only the turns that actually
contain the new word have anything to compute.

### Skill use (deterministic, session-level)

- **Skill load** (a skill brought into the agent's context) is a call to the host's skill tool, or a read of the skill's `SKILL.md` on a host that has no such tool. One load is one call.
- **Skill use** is the list of skills a session loaded, each with its name, how many times it was loaded, and how many of those calls failed. It records what the agent loaded, never what was available. The instruction corpus is read from disk as it is now, so the skills installed during a past session cannot be recovered. A session that loaded none gets an empty list and still has a record, so a rate over sessions keeps its denominator.
### Attention (deterministic, session-level)

- **Attention gap** is the time from the agent's last activity (its latest assistant message or tool result) to a user-role message. A harness notification filed under the user role is not the agent finishing, so the agent counts as waiting since before it.
- **Attended message** is a user-role message whose message origin a rule or the decision model settled as `typed`. Other origins say nothing about when a person looked at the screen. A message whose origin node is `decided: false` carries a provisional `typed` label that nothing settled. Its gap is counted apart, and the statistics ignore it.
- **Unmeasured** describes a typed message with no gap: the first turn, or a missing timestamp. It is counted and never read as zero seconds.
- **Agent wait** is the distribution of attention gaps in a session. A long wait means the agent sat idle for a person. It doesn't say the person was busy elsewhere.
### Git commands (deterministic, session-level)

- **Git command event** is a shell command that commits, pushes, or merges a pull request, with the host's verdict on whether it worked. It is read from the command with heredoc bodies and quoted strings removed, and the program must be the first word of its command, so `echo git commit` runs nothing. A dry run and a help request are not events, and neither is `gh pr merge --auto`, which only arms a later merge, or `--disable-auto`, which cancels one. The host's success verdict is checked against the result text when the result row contains one result, because git exits 0 for some refusals and a pipe hides the exit status. A call that chained several commands (`&&`, `;`, a pipe, or lines) and failed has one verdict for all of them, so each of its events is marked **shared**: the failure is not pinned on one command. Each event says whether its text was checked: a row with several results joins their texts, which cannot be attributed to one call, so only the host's verdict decides there.
- **Git commands record** is the list of a session's git command events with a count per kind. A session that ran none gets an empty list and still has a record, so a rate over sessions keeps its denominator. A commit shows the session ran `git commit` and it worked. It never shows the work was right, so the system still assigns no outcome to a session. Opening a pull request belongs to `pr-opened`.
- **Writing turn** is a tool call in which the model wrote text for a reader who is not in the conversation: a pull request body, a commit message, a ticket, a card, a document, or a message to another agent. Each text the call wrote is one **writing text**, with its kind and its audience. A chat reply is not a writing turn. A file a call writes takes the kind of the first later call that sends it to a reader.

### Repository identity (deterministic, session-level)

- **Repository key** is the one name a session's repository goes by: the forge address `host/owner/name`, lowercase, without credentials or a trailing `.git`. It comes from the session's own git commands and never from a folder name.
- **Repository hint** is a forge address a session's git commands touched: **remote_output** (printed by `git remote`, `git push`, `git fetch` or `git pull`), **pr_url** (printed by a `gh pr` command), **gh_repo_flag** (the `--repo` value of a `gh` command), or **command_url** (written in `git clone` or `git remote add`). They are listed from strongest to weakest, and the most-supported address among the strongest basis present decides.
- **Working-directory scope** limits the hints to commands that ran in the session's working directory or below it. A command with a directory outside it, or one held in a variable, is left out.
- A session with no hint has a null key and the basis **none**. The share of such sessions is the share left unplaced, and the coverage is its complement. A concentration figure is read beside that share.
### Activity and concurrency (deterministic)

- **Activity window** is a stretch of wall-clock time in which a session was running. Each gap between two messages counts up to the idle cap, and each timed tool call counts for its whole span. Overlapping stretches merge, so a session's windows never overlap. A message without a timestamp doesn't add to a window, and the node counts it.
- **Concurrency** is how many sessions were active at the same moment. It belongs to the corpus, so no node stores it: a session's node would change whenever another session was added. It is a read-time fold of the sessions' activity windows (the `concurrency` output), which keeps rendering a pure read and the graph append-only.
- **Agent time** is the sum of sessions' active time. With concurrent agents it exceeds the operator's own time, so a total of it is never read as hours the operator worked.
### Delegation (deterministic, session-level)

- **Delegation** is a call that hands work to a child agent. The child's own transcript is a separate session that records the parent.
- **Delegation outcome** is how the host recorded the end of a delegation: **completed** (the host didn't report a failure), **failed**, **killed** (stopped before it finished), **revived** (the call resumed an earlier run), **unanswered** (no result ever arrived), or **other** (a background status the analyzer doesn't know). A background-task completion decides first, because the call itself only acknowledged the start. **Completed** never says the child's work was right.
- **Parent link** is a session's `parent_session` together with its `parent_kind`, which says what the link records. A **fork** (`fork`) is a pi session forked from its parent: it copies the parent's history, and the person keeps typing in it. A **child agent's session** (`child`) was started by the parent's agent, which wrote its prompts: a pi child run, whose `run-N/session.jsonl` sits under the directory named after the parent's session file, and every parent link another harness records. Sync records the kind with the link, by one rule in `src/sync/pi-naming.ts`, and a reader asks `parent_kind`, never the source, whether a link is a fork. The link always names a session row, so a host that records its parent as an id its own rows do not carry has that id resolved: a codex child's header names the parent's bare thread id, while a codex row is keyed by that thread id and its rollout file's name, because a resumed session writes a second file under the same id. The link then names the parent's rollout file that was current when the child started, meaning the latest file that started at or before it, or the earliest file when every file started after it. Sync and the migration's repair read one rule for it in `src/sync/sources/codex/parent-link.ts`, and a link that names no indexed row stays as the host recorded it, so a later pass resolves it once the parent is indexed. An analyzer whose result depends on the link puts it in each unit's source set (`src/analyze/parent-link.ts`), and a change to a link puts the session and its parents back on the plain-fill queue, so a link recorded after the analysis redraws those units on the next plain run.
- **Work moved to children** is the child agents' sessions that name a session as their parent, with the messages they contain, beside the parent's own message count. It is a measure of volume, not of value. A fork copies the parent's history, so it is never counted as a child.

### Message questions (decision model, message-level)

- **Message question** is a small classifier question about one message, such as the kind of prompt it is. An analyzer registers it with an id, a version, the analyzer that reads the answer, the message origins it applies to, and a Choice, Score or Noul question. The registry is a table that an analyzer loaded from disk can add to. The question judges the person's own words, with pasted and quoted text and harness blocks cut out.
- **Message answer** is the decision model's answer to one message question for one message. The `message-answers` analyzer stores all the answers for a message on one node, anchored to the message, under the keys `id.v<version>`. The node records the `message-origin` node it read by a `consumes` edge.
- **Question batch** is the questions one request carries. A request includes every question a message has no answer for, whoever registered it. The message goes to the model once, however many analyzers ask. An answer belongs to one question id and version for one message. The layer sends a question only when that pair has no stored answer.
- **Adding or changing a question** moves the registered set, which is part of the analyzer's config identity. The nodes go stale for the `config` reason, and `--revise config` writes a revised node for each message. The revised node keeps every answer whose id and version are unchanged and asks the model for the rest. A message with nothing new to ask costs no call.
- **Unknown** is the reading of a message with no answer: no decision model is configured, or the answer is below the reader's confidence. A reader reports unknown apart from zero.

### Prompt form (session-level)

- **Prompt** is a user-role message a person typed: its message origin is `typed` and settled. Pasted blocks, quotes and harness envelopes inside it are cut, and the rest is the person's own words.
- **Prompt kind** is the classifier's answer to the message question `prompt-kind`: **question**, **instruction**, **correction** or **other**. The classifier reads meaning, so a question without a question mark, or in a language that has none, is still a question. A prompt with no answer, or one below the configured confidence, is **unknown**.
- **Prompt form** is a session's prompts folded into counts per kind, a length distribution, and the number of prompts that held a list, a heading, or a code block. Counts and buckets add across sessions. An undecided message is counted apart and its form isn't read, because its label is provisional.

### Corpus fingerprint (an output, shareable)

A fingerprint describes a body of sessions to someone who must not see them.

- **Corpus fingerprint**: an output (see *Output*) that states numbers about a corpus: the sessions of chosen sources and a date range, read as of a day. It carries a schema version, the as-of day, the filter that was asked for, and the session count, and it neither writes to the graph nor runs analysis. When an analyzer has not run on enough sessions, the fingerprint withholds that section instead of filling it.
- **Shareable value**: a value a fingerprint may contain. It is a number, a day, or a member of a fixed list such as a source, a failure class from the catalogue, a lexicon category, or a friction type. Session ids, paths, titles, project names, message text, matched words, and the ids of custom analyzers are not shareable, and the schema has no field for them.
- **Objective and inferred figures**: an *objective* figure is counted or timed from the transcript, or found by a deterministic analyzer. An *inferred* figure rests on a language model's judgement. The fingerprint files it in its own section, so a reader treats it as an estimate. A frustration signal is inferred even though matching it is deterministic, because a model judged the word.
- **Fingerprint contributor**: one section of the fingerprint, described the way an analyzer is described. Its definition contains a section id, whether the section is objective or inferred, and the list of measures. Its `read` returns rows of numbers and short strings. An analyzer exports its contributors from `fingerprint.ts` beside `index.ts` and lists them in `Analyzer.fingerprint`, as it lists `outputs`. A contributor that reads the session index instead of an analyzer is defined in `src/fingerprint/contributors/`. Registering one adds a section without a change to the builder.
- **Version floor**: the first analyzer version whose nodes mean what a section reads. A section with a floor measures a session when the analyzer's latest run on it, and every current node of it, is at the floor or later. A fill run leaves a node whose inputs did not change current, so the run's version alone says nothing about the nodes. `prospect analyze --revise minor` brings such a session up to the floor.
- **Measure**: one figure of a section. It is a distribution over fixed buckets, a total, a count of sessions, a count of distinct values, or a breakdown over lists the contributor fixed in advance. A contributor declares measures and leaves the guard to the builder. The builder applies the minimum group size to each, and the schema for the whole fingerprint is composed from the declarations, so a contributor cannot publish a value outside a number, a day, or a member of its lists. A value outside a list counts as `other`. A measure may point at its definition in the metric registry by id (`<analyzer-id>.<metric-name>`). The pointer is documentation: nothing reads it at run time and a fingerprint never prints it.
- **Corpus count**: a measure of things that belong to the corpus and not to one session, such as the terms a model judged once for every session, or the clusters that several sessions report. It names what it counts, from a fixed list, and it may count distinct values of a field that is never printed. A breakdown of it names the corpus count its groups are shares of. The minimum group size applies to the sessions the things came from. `prospect fingerprint compare` shows a corpus count as it is, because dividing it by the sessions would state a per-session figure that does not exist.
- **Fingerprint renderer**: a format the fingerprint can be printed in, keyed by id (`json` by default, `csv`), the way an analyzer's outputs are keyed. A renderer is handed the finished fingerprint, after the guard and the schema check, and returns text. It has no database access, so a new format cannot widen what is shared.
- **Minimum group size**: the fewest sessions any published figure may rest on (5). A histogram bucket under it merges into its smaller neighbour. A breakdown group under it folds into `other`, which is published only when `other` reaches the minimum too. A total or a count of sessions that rests on 1 to 4 sessions is withheld, and so is a section built on fewer than 5 sessions. Merging buckets, instead of hiding one, stops a reader from recovering a small count by subtracting from the total. The session count is the exception: the fingerprint states it whatever its size. Only the built-in analyzers contribute by default, because a locally authored analyzer picks its own ids and shapes and nothing about it has been reviewed as shareable.

A known leak is accepted. A source or a group under the minimum is dropped from its breakdown, so a reader who subtracts the listed groups from the session count learns how many sessions were dropped, though not what they were. Nicolas decided on 2026-10-31 to keep it. The count of dropped sessions says nothing about their content, and the alternatives (adding the remainder to the largest group, or withholding the whole breakdown) would distort the larger groups or hide figures that are safe to share.

### Language-model access

- **Model tier** — an abstract quality/cost band (**cheap**, **mid**,
  **expensive**) rather than a concrete model name. An analyzer's *default* tier
  is part of what its version ships; the **tier→model mapping** is the user's
  config. Before a node's identity is computed the tier resolves to a concrete
  model, and that resolved model is part of **config** — so changing which model
  a tier maps to is an ungraded config change, picked up by a run that includes
  the `config` reason.
- **Model pin (per run)** — a single run may pin *every* tier to one specific
  model, overriding the configured mapping for that invocation. That is a config
  change for the run: the pinned model is part of identity, so a pinned run
  produces its own nodes, and the model used and the model recorded can never
  disagree. Existing nodes become stale for the `config` reason rather than
  being silently reused.
- **LLM caller** — the single seam through which any analyzer reaches a language
  model. In normal operation it routes through the host agent platform's own
  model provider system, so credentials and model availability are managed in one
  place and never reimplemented here. In tests it is replaced by a deterministic
  stand-in so the suite needs no network and no API key.

### Measurement and comparability

Every number a report prints comes from a node or from the messages. A reader
can check it only if the number has a stated meaning, a stated method, and
stated limits. Each analyzer declares those for its metrics next to its code,
and `prospect metrics` prints them. These terms are the vocabulary of those
definitions.

- **Metric**: a number derived from the index: stored in a node, or computed by
  a read over nodes and messages. A metric has a name, a one-sentence
  definition, a measurement class, a unit, a denominator, and known limits.
- **Measurement class**: how a value was decided. A **counted** value is counted
  or timed from the transcript with no judgement. A **rule-based** value comes
  from a deterministic analyzer applying a hand-written rule or catalogue: the
  same input always gives the same output, but the rule can be wrong. An
  **inferred** value was judged by a language model or a decision model and is an
  estimate. A report keeps the three apart.
- **Denominator**: the population a rate is a share of. Every rate states it,
  because the population moves. The turns a classifier judged are the turns its
  version chose to escalate, not all turns, so a share of classified turns
  describes that selection.
- **Coverage**: the share of a denominator that an analyzer actually read. A
  figure with low coverage describes the sessions it read, and a month with
  different coverage describes different sessions.
- **Capture era**: the span of sessions indexed while the sync layer stored a
  named field. A field added later is unknown in earlier sessions until they are
  synced again, and unknown never reads as zero. The call id, the stop reason,
  the billed cost, the recorded model, the tool inventory, and the provider
  message id each started a capture era.
- **Series break**: a point where a metric changes meaning or population: a new
  analyzer version, a new resolved model, a new capture era, or a change of
  harness. A comparison across a series break compares two measurements, not one
  trend. The repair is to recompute the whole window to the current recipe with a
  revise run (graded by the analyzer's version move). Until then, compare only
  inside an unbroken stretch.
- **Session ending**: how a session stopped, read from the last events of its
  transcript. The session-ending analyzer decides it with rules and no model.
- **Ending label**: the session ending reduced to one of five values, listed in
  the order the rules are tried. **errored**: the last recorded events are
  failures. **abandoned**: the transcript stops with work unfinished (the operator
  aborted the last generation, a tool result nobody answered, a user message the
  agent never replied to, or an assistant step still issuing tool calls).
  **handed-off**: the last message is a short closure from the user, such as
  "thanks". **resolved**: the agent wrote a substantive final summary and the most
  recent verification-class command succeeded (or, with no such command, the last
  tool result succeeded). **unclear**: everything else. The label is a coarse
  ranking input and never gates detection. It reads outcomes from the action
  stream, so a session whose calls and results could not be paired cannot be
  labelled **resolved**.
- **Session keywords**: the terms that most set one session apart, each scored by how often the session uses it against how many sessions use it at all. A read, never a node: the score depends on the whole corpus, so it moves whenever a session is added, and a node would have to change with it. Its definition is a metric in the sense above, with the denominator "sessions in the index" and the measurement class **counted**. It reads user and assistant text only, and drops function words with a hand-written list in English and French. Three filters keep what is not a word out. At index time it drops numbers, hashes, UUIDs, paths, timestamps, durations and sizes, clock times, ordinals, counts of thousands that are no known context window, and random identifiers (eight or more characters that mix letters and digits and are not a word with a short version suffix). It splits a camelCase identifier into its words before lowercasing, so no flattened identifier reaches the index as one long term. At ranking time it drops a long letters-only term (16 or more letters) with one occurrence in one session, so a rule change there needs no rebuild; a real long word seen once in the whole corpus is lost with them.
- **Term index**: two tables kept next to the full-text index and derived from `messages` alone. They hold each session's terms with a count, and each term's count of sessions. Sync updates them in the transaction that stores the messages, so they never need a refresh. They are index, not analysis: nothing in them is a judgement, and the migration rebuilds them from `messages` when they are missing or were written under other tokenizing rules.

### Proposals (the product)

- **Proposal** — a single, concrete, reviewable suggestion to improve a steering
  artifact: what to change, where, why, with what confidence, and backed by
  evidence drawn from the conversation. Proposals are the system's output and the
  only thing a human is asked to act on. A proposal is either a **friction
  proposal** or a **reinforcement proposal**, distinguished by its severity.
- **Friction proposal** — a proposal whose severity is one of *friction*,
  *correction*, or *waste*: it identifies something that went wrong and suggests
  how to fix it. This is the original and default proposal kind.
- **Reinforcement proposal** — a proposal whose severity is *reinforcement*: it
  identifies something the agent did *right* — a positive pattern worth encoding
  into standing instructions so the agent keeps doing it. Reinforcement proposals
  are the product of analysing successful sessions and contrast. They carry the
  same target/evidence/confidence structure as friction proposals, but their
  intent is "keep doing X / encode the working pattern," not "fix what went wrong."
- **Target** — what a proposal would change (a category such as a standing
  instruction file, a skill, a tool description, configuration, or the set of
  installed **extensions**, plus an optional location within it — for an
  extension, the package spec). The categories are open by construction: a new
  one is a new value, never new schema.
- **Severity** — the nature of the signal behind a proposal (for example
  friction, correction, waste, suggestion, insight, or reinforcement). It
  describes *why the proposal exists*, not how urgent it is.
- **Confidence** — how much to trust a proposal. Two kinds, never conflated: the
  **model-rated** confidence the synthesising model assigns to itself, and the
  **replay-validated** score produced by validation (below). When a proposal has
  been validated, its grounded score supersedes the self-rating for ranking and
  display, and the view labels which kind it is showing.
- **Replay validation** — an offline check of whether a proposal would actually
  have helped. For each of the proposal's originating high-signal turns
  (`source_message_ids`, attached by the session summary), a *distinct* validator
  model classifies the turn twice — once as-is, once with the candidate rule
  injected as a standing instruction — and the proposal is credited only where
  injecting the rule turns friction into no-friction. The grounded
  **validated_score** is the fraction of friction turns the rule averts, and the
  proposal's **validation status** is **supported**, **unsupported**, or
  **unvalidated** (not yet tested). The result is a content-addressed
  *validation* node that `consumes` the summary and `anchors` to the replayed
  turns; the score is written back onto the proposal for fast ranking. This is
  advisory only — it grounds confidence, it never edits anything — and it
  deliberately inherits the classifier's blind spots (text-only, no tool calls),
  so the score is labelled *replay-validated* rather than presented as ground
  truth. Proposals whose target is an **extension** are skipped, not scored:
  the test injects the proposal as a standing instruction, and "install this
  package" is not something a text classifier can act on — scoring it would
  produce a number out of noise. They stay *unvalidated*, which is what they are.
  Replay validation also cannot tell a new rule from one the agent already had:
  its baseline replays the turn text without the instructions that were in
  force, so a restated rule "averts" friction exactly as well as a new one. That
  question is the *restatement check's*.
- **Instruction corpus** — the standing-instruction text a session ran under:
  the harness's global instruction file, the project instruction files the
  harness loads walking up from the session's `cwd` (Pi: one `AGENTS.md` or
  `CLAUDE.md` per directory; Claude Code: `CLAUDE.md`, `.claude/CLAUDE.md`,
  `CLAUDE.local.md`; Codex: `AGENTS.md` per directory), and any files the user
  configures as in scope (a skill's text, a protocol an orchestrator injects
  into every sub-agent brief — text no transcript records and no `cwd`
  reveals). Transcripts do not keep a copy, so
  the corpus is read from disk **as it is now**, which is the question a reader
  of a proposal is asking: *is this rule already in the file I would add it
  to?* Each file enters a unit's source set as an `instruction` source keyed by
  path and content hash, so editing a file re-identifies every check that read
  it and the next scan finds those checks missing. A session whose harness is
  unknown gets no harness files: guessing a host would put the wrong host's
  rules in scope.
- **Restatement check** — for each open **rule-shaped** proposal (one whose
  target is a standing instruction, skill, or prompt), a model reads the
  proposal and the instruction corpus and says whether the rule is already
  stated there — in any wording, or from its other end ("the orchestrator never
  closes tickets" and "whoever opens the PR closes the ticket" are one rule). It
  is semantic by necessity: a rule proposed after the fact rarely shares words
  with the rule that exists, so term matching misses real restatements and fires
  on coincidences. A claim that the rule exists must **quote** it, and the quote
  is checked verbatim (whitespace- and markup-insensitive) against the corpus
  before it is believed. The result is a content-addressed *restatement* node
  that `consumes` the proposal's summary; its verdict is written back onto the
  proposal like a validation score. When the corpus exceeds the budget, the
  passages sharing the most terms with the proposal are what the model reads —
  that ranking chooses what is read, never what is concluded.
- **Rule status** — the restatement check's verdict on a proposal: **gap** (the
  corpus does not state the rule), **partial** (it states part or a weaker form),
  **restated** (it already states it), **ungrounded** (the model said it does,
  but its quote is not in the corpus — neither a gap nor a restatement was
  shown), or **unchecked** (not rule-shaped, no corpus on disk, or not yet
  judged). A restated rule is an **adherence finding** — a rule that exists and
  was not followed — as distinct from a **gap**, a rule that does not exist. The
  friction is equally real; the response is not: an adherence finding goes to
  whoever owns the behaviour, a gap to whoever owns the document, and adding a
  restated rule to a context-budgeted file costs every future session and
  changes nothing.
- **Positive signal** — a deterministic or model-derived observation that
  something went *well* in a session: the task was completed without correction,
  a correction was followed by a clean recovery, or the tool-failure density was
  low. Positive signals are recorded in the session digest alongside friction
  signals and give the synthesiser **success/failure contrast** — a baseline of
  "normal" or "good" against which subtle friction becomes more visible.
- **Success/failure contrast** — the technique of comparing successful and
  failed trajectories for the same class of task, so the synthesiser can spot
  patterns that friction-only analysis misses. ExpeL (Zhao et al. 2023) shows
  that comparing successes against failures is what produces useful insights;
  summarising only one side is insufficient. Two 2026 results reach the same
  premise by different routes: Dubey (2026) fits its failure detector as a
  *one-class* model on healthy runs alone and flags deviation from that
  baseline, and SWE-Replay (2026) *discards* trajectories whose outcome was bad
  before mining them, on the grounds that their intermediate steps mislead —
  worth about four points in their ablation. The second of those marks a gap we
  still carry: a session's **ending label** is coarse and no proposal is weighted
  by it yet, so friction from a session that succeeded anyway is mined
  identically to friction from one that was abandoned. In pi-prospector the
  contrast works
  at two scopes: **within-session** (a clean pair versus a friction pair in the
  same session) and **cross-session** (a session is handed a compact digest of up
  to N *smooth* sibling sessions in the same repo/`cwd` as negative examples —
  "what the smooth sessions did instead"). Cross-session contrast is derived
  deterministically from the siblings' **raw messages** (present after ingest,
  before any analysis — so it never depends on analysis order or on a sibling
  being analysed yet, and can never form a cycle between session-overview nodes),
  reusing the deterministic turn-pair-core scoring to decide which siblings are
  smooth. Each selected sibling is folded into the session-overview node's
  **source set** as a `session`-kind source ref whose id embeds a hash of the exact
  contrast digest, so the node's `input_key`/`output_key` stay content-addressed
  and reproduce across a DB rebuild, and a `contrasts_with` edge records the
  provenance. This is contrast for *detection*, not cross-session merging.
  *Churn caveat* (expected, and the price of correctness): because the siblings
  are genuinely inputs, editing/adding/removing a smooth session in a repo changes
  the `sourceSetHash` of every friction session's overview in that same `cwd` — so
  those overviews re-identify as `missing` (a fresh recipe over a new source set),
  not as `stale`, and are recomputed with an LLM call on the next run. Their
  subject is still the session, so each new overview revises the session's
  previous one (see **Supersession**), and the session keeps one current
  overview. Selection is capped at `maxContrastSiblings` (default 3) ranked by
  pair count, so a new, more substantial smooth sibling can also *swap* which three
  are chosen, reshuffling identities across the repo. This is correct — the nodes'
  inputs really did change — but it is churny when `crossSessionContrast` is on by
  default. The follow-up that bounds it is a per-`cwd` smoothness cache so the
  candidate scan is not repeated per session; consolidation/dedup of the resulting
  proposals remains explicitly out of scope.

  **Prior-occurrence recall** (`recallPriorOccurrences`, off by default) is the raw
  counterpart: instead of a distilled sibling digest, the synthesiser is shown raw
  windows of *earlier* sessions in the same `cwd` that resemble this session's
  friction turns (`session-overview/recall.ts`, after arXiv:2610.30755). Recall
  never crosses projects, and a message any secret rule set matches is never
  recalled; a session with no `cwd` recalls nothing. Same identity discipline —
  derived from raw messages, never analysis nodes; each window folds into the source
  set as a `message` ref carrying a hash of the window text; a `recalls` edge
  (node → message) records provenance. "Earlier" is by timestamp against the target
  session's first message, so a session synced later never re-identifies an older
  overview; a session with no timestamps recalls nothing rather than guess.
- **Materialisation** — the step that lifts proposals out of a summary node into
  the fast, reviewable proposal store, attaching the evidence trail via
  *produces* and *anchors* edges. That trail is browsable after the fact: from a
  proposal you can walk back through the node that produced it to the turns it
  consumed and the messages they anchor, and read those turns verbatim
  (`prospect show`).
- **Textual gradient** — the per-friction record that a synthesis step produces
  *before* generating proposals: a concise *why it failed → what to change*
  explanation, consisting of a description of the friction, what should change,
  the session evidence supporting it, and a severity rating. The textual
  gradient is the exhaustive enumeration of distinct friction; proposals are
  derived from it.
- **Enumerate-then-propose** — the synthesis discipline where the model first
  enumerates *every* distinct friction point as a textual gradient, then emits
  one proposal per enumerated point. The model does not prune or merge
  distinct friction during generation; volume is managed downstream by
  display-time grouping, not by suppressing distinct signals at synthesis time.
- **Proposal status** — where a proposal sits in its lifecycle: **open** (awaiting
  a decision), **applied** (accepted/acted upon), **rejected** (declined), or
  **duplicate** (recognised as the same as an existing open proposal).
- **Decision** — the human's verdict on a proposal: **accepted**, **rejected**,
  or **accepted_modified** (the idea was useful but the human did something other
  than the literal recommendation). A decision is *external human input* — the
  same category as a conversation message, the opposite of derived analysis — so
  it is **not** an analysis node and is **never** folded into a proposal's
  identity. Decisions are recorded append-only and keyed by the proposal's
  content-addressed **input key** (not a row id), so a decision re-attaches to the
  regenerated proposal after a wipe-and-recompute: it is durable memory of how the
  human responds, and the corpus of decisions is the intended input to a future
  meta-analyzer that proposes improvements to raise proposal quality.
- **Disposition** — how the human acted on an accepted proposal: **planned** ("I
  will do it"), **done** ("I did the recommended action"), or **done_differently**
  ("the idea triggered a different action than recommended"). Disposition captures
  the realistic feedback loop where accepting a proposal and acting on it are the
  same moment, and where the action taken may diverge from the literal text.
- **Assertion** — a content-addressed, append-only *judgement* the operator (or
  the reviewing agent on their behalf) makes about a derived subject, recorded
  as external human input — the same category as a decision or a conversation
  message — never as an analysis node. Each assertion is about a
  `subject_kind`/`subject_key` pair (the *content* key: a term, an `input_key`,
  …) and carries a **verdict** (the kind of judgement). Identity is
  content-addressed from kind+key+verdict, so an assertion survives a
  wipe-and-recompute and an edge referencing it reproduces on any machine. The
  next kind of operator feedback is a new verdict value, never new schema.
  The relation is generic: **proposal decisions and remediations live on it
  too** (the follow-up that folded them on), so mutes, decisions, and shared
  remediations are one uniform corpus of operator judgement, keyed the same way.
- **Decision assertion** — a proposal decision stored as an assertion:
  `subject_kind='proposal'`, `subject_key=<the proposal's input_key>`,
  `verdict=accepted|rejected|accepted_modified`, with the decision's
  `disposition`, `actual_change`, and `harness_ref` kept verbatim. Because it is
  keyed by the content-addressed `input_key`, it re-attaches to a regenerated
  proposal after a wipe — the exact durability contract of the legacy
  `proposal_decisions` table, now uniform with mutes. A shared remediation is a
  `subject_kind='remediation'` assertion (its `subject_key` is the remediation
  id), and each decision assertion in the batch carries that id in its
  `remediation_id` to preserve the grouping. This migration is **additive and
  reversible**: legacy `proposal_decisions`/`remediations` rows are folded onto
  the relation (and new decisions still written to both) while the legacy
  tables are kept intact as the rollback, dropped only by a later change — and
  it is *verified by content* (a reconcile that proves every decision
  round-trips) rather than by "it ran", because decisions cannot be recomputed.
- **Mute** — an assertion whose verdict is *muted*, applied today to a **lexicon
  term** (`subject_kind='term'`): it stops a term from matching new turns, and it
  silences the hits the term already produced. The silence is a `mutes` edge from
  each affected hit node to the assertion — the edge kind means exactly that, and
  it is what every reader filters on, so a muted term's past hits stop counting
  towards friction, digests and reports. The mute set is the user's `config`, so
  an analyzer that consults term mutes folds a hash of the currently-active mute
  set into its **config fingerprint** — muting therefore marks the affected nodes
  `stale/config`, a plain fill never recomputes them silently, and `--revise
  config` cleanly recomputes them with the old nodes preserved as lineage. A
  silenced hit stays an *input*: the source set does not change, so a
  recomputation is a revision of its predecessor rather than a sibling, and the
  mute-era conclusion is retracted when the mute is lifted, handing the head of
  the lineage back to the conclusion that holds again. Unmuting is append-only via
  `superseded_at` — the mute row stays inspectable with its reason and time, and
  the `mutes` edges it carried become inert, so the hits count once more. A
  reader takes the hits at their **current generation**: a revise leaves the
  superseded node live beside its replacement, so summing every live hit would
  count one signal twice. The mute corpus is operator judgement, and like the
  decision corpus it is natural training input for improving the classifier.

---

## 3. Why the architecture is shaped this way

Each decision below exists to serve the guiding intent — traceability and cheap
recomputation — and to avoid a specific failure mode.

### Append-only analysis, never mutation

Analysis results are written once and never changed. The reason is trust: if a
proposal could be silently rewritten, you could never be sure the evidence you
are looking at is the evidence that produced it. Append-only storage means every
conclusion is permanently tied to the exact inputs and recipe behind it, and
re-analysis adds rather than overwrites.

### Relationships live only in typed edges

There are no parent pointers and no relationship fields buried inside nodes.
Every link is an explicit edge with a named kind. The reason is that the
interesting questions are all about relationships — *what evidence backs this
proposal, what did this summary consume, which version revised which* — and a
single typed-edge fabric answers all of them uniformly. Hiding some relationships
inside nodes and others in a side table would make traversal inconsistent and
provenance unreliable.

### Identity is the recipe (idempotency by input key)

A node's identity is the fingerprint of everything that determines its content:
the analyzer, its **version**, its **config**, and its **inputs** — condensed
into the **input key**. This is what
makes re-running safe and cheap, and it separates two kinds of change. A change
the analyzer's *author* ships — new logic, a reworked default prompt, a different
default tier — is a **version** bump, and the author grades it major or minor. A
change the *user* makes — a threshold, a prompt override, the tier→model mapping,
a model pin — is **config**, and it is never graded; a different prompt or model
"is just different." The resolved model is part of config, so changing which
model a tier maps to makes the affected nodes stale for the `config` reason —
picked up only by a run that asks for it, so a model swap never forces surprise
recomputation. Deterministic analyzers use no model, so nothing about model
settings touches their identity. Leave version, config, and inputs all the same
and nothing is recomputed.

Identities are **content-addressed end to end**. The input key folds in only
inputs (the config's *content* hash, not any database row id; and upstream
sources by their **output key**, not their incidental node id), and the output
key is `hash(input_key, content)`. So the same sessions analysed with the same
analyzers reproduce byte-identical keys on any machine and after any wipe, and
the graph forms a Merkle DAG whose integrity can be re-derived from content
alone (`prospect verify`). Crucially, this is what makes "output matters for
consumers" automatic: because a consumer references its sources by their output
key, a changed upstream output is a new output key, which changes the consumer's
input key and correctly marks it for recomputation — while a *re-run that
reproduces the same output* changes nothing.

### Incrementality by scanning, not by cursors or crash recovery

The system does not keep progress bookmarks and does not maintain crash-recovery
state. Instead, before doing anything it scans: it enumerates the work each
analyzer could do and classifies every candidate as missing, stale, or current
using cheap fingerprint lookups. Whatever is missing gets done; whatever is
current is skipped. The reason is robustness through simplicity: there is no
bookkeeping to get out of sync, nothing to repair after an interruption, and no
way for a stored cursor to disagree with reality. The graph *is* the source of
truth about what has been done, so an interrupted or *failed* run simply leaves
some units missing, and the next scan picks them up. A unit that fails records an
error node for visibility, but because that node carries a decoupled identity
(recipe + message + timestamp) it never claims the recipe's slot — so the unit
stays missing and **self-heals on the next plain fill**, with no special retry
mode. To make that automatic, a session is only retired from the unanalysed queue
once it completes with no errors; a session that had any failure stays queued, so
the next fill re-scans it, recomputes only the still-missing units, and leaves its
prior error nodes intact. Retirement is per *covered content*, not a one-way
flag: a clean run records the message count it read, and a session whose count has
grown since then stays in the queue, because the units its later messages add are
missing work like any other. The watermark is a scheduling hint, never the source
of truth — it is read only to decide whether to scan, and what to compute is still
whatever the scan classifies as missing. It is also conservative: a count read
before the run can only under-claim, so a message synced mid-run costs a re-scan
and never goes unanalysed. This is a deliberate departure from earlier designs that
tracked per-session cursors and recovery status.

### Versioned lineage and the reach of a run

Because analysis logic will keep improving, the system treats a better analyzer
as a *new version* rather than an edit. By default a run is frugal: it fills only
genuinely missing work and never touches subjects that already have a node. When
you have improved an analyzer, or changed your own config, you widen the run's
reach with **revise reasons** — `major` and `minor` for the author's version
bumps, `config` for your own setup changes, in any combination. A run then
re-analyses the matching stale subjects and records each new result as a fresh
version linked back to its predecessor by a *revises* edge. Crucially, the
reasons only *select* what to touch; whatever is touched is recomputed to the
current recipe in full, so you never produce a half-updated node. The old and new
conclusions coexist as navigable alternatives, giving you both economy (don't
redo good work) and the ability to audit how conclusions evolved — without ever
losing the earlier ones.

Lineage follows the subject, not the source set. A session keeps growing after
its first analysis, and a session-level unit that reads every message gets a new
source set with each new message. Keyed on the source set, the node drawn from
the whole session had no predecessor, so the node drawn from the shorter session
stayed current beside it, and every aggregate counted that session once per run
that saw it grow. Keyed on the subject, the new node revises the old one, and the
current generation holds one node per subject.

### Dependency-scoped visibility

An analyzer can read the conversation and its own past output, plus the output of
the analyzers it explicitly declares as dependencies — and nothing else. A
dependency read returns that dependency's current generation: a node that a live
node revises is lineage, and a consumer that read it would count one conclusion
twice.
Attempting to read undeclared analysis is treated as an error, not quietly
allowed. The reason is to keep the analysis pipeline a clear, declared dependency
graph: composition stays predictable, ordering can be derived, and no analyzer
can develop a hidden reliance on another's internals.

The rule governs *analysis*, and **outputs are exempt**: an output may read any
analyzer's nodes without declaring a dependency. This is narrower than it looks.
The rule exists so that a node's identity names every input that shaped it —
that is what makes recomputation honest. An output has no identity, produces no
node, and writes nothing, so it cannot create a cycle, cannot make anything
stale, and cannot be depended upon in turn. A report over two analyzers'
findings is the ordinary case, and expressing it as a dependency edge would
reorder real analysis work to satisfy a rendering concern.

### Rendering is separate from analysis

Producing a node and producing a file are different jobs with opposite
lifecycles, so they are different concepts rather than two modes of one.

A node is expensive to earn — it may have cost a model call — and must not
change under a reader, which is why it is content-addressed, append-only and
recomputed only when its recipe genuinely goes out of date. A file is the
opposite: cheap, disposable, and expected to differ every time the question
differs ("show me yesterday instead"). Modelling a report as a node would force
one to inherit the other's costs — either reports become immutable and go stale,
or nodes become rewritable and the append-only invariant dies.

Keeping them apart buys three things. Rendering is safe to repeat, because it
writes nothing. A failed render costs a re-run rather than a repair, because
there is no half-written record to reconcile. And an output can freely fold
across analyzers, because it is a read.

The corollary is that an output never *fills* the graph: it displays what
analysis has already found. A report that looks empty means analysis has not
run, and the tooling says so rather than rendering a blank page as though the
day were quiet.

### Deterministic first, language model second

Analysis is layered. A deterministic layer measures every turn with no model
calls at all — lengths, tool failures, wasted output, signs of correction, a
friction score. Only the turns that look high-signal are escalated to a
language-model layer for a nuanced judgement, and only then does a session-level
layer synthesise everything into proposals. The reason is cost and reliability:
the cheap, repeatable layer does the bulk of the triage and always works, the
expensive layer is spent sparingly on the moments that warrant it, and the whole
pipeline still produces useful structure even if the model layer is unavailable.

Two independent 2026 results argue this layering is not merely the cheap choice
but the accurate one. Dubey (2026) builds both layers for live agent monitoring
and finds the deterministic checks beating the trained monitor outright — 60% of
failures caught at zero false positives, against the learned monitor's 54% at a
17% false-alarm rate — and the deterministic layer transfers across model
families unchanged where the monitor's transfer falls to chance. SWE-Replay
(2026) reaches the same conclusion from the other side: its LLM-as-a-judge
selector underperforms a cheap deterministic signal at higher cost. A model
asked to *judge* is the weak link in both systems; a model asked to *interpret
a specific escalated case* is not. That is the split this layering encodes.

A final, optional layer **replay-validates** the proposals (see *Replay
validation*): it re-judges each proposal's originating turns with and without the
candidate rule, using a distinct model, and grounds the proposal's confidence in
whether the rule actually averts the friction — turning a self-rating into an
empirical score without ever editing anything.

**Tool arguments and error payloads are first-class evidence.** Analyzers may
consume tool-call arguments and tool-result error text, not just message prose.
This lets the classifier diagnose the *mechanism* of a failure (wrong flags, a
missing `--repo`, targeting the wrong resource) instead of paraphrasing the
user's complaint. DebugRepair (2026) makes the general form of this argument:
outcome-level failure symptoms show *how* a failure was observed but not the
intermediate state needed to explain it, so a model reasoning from symptoms
alone infers causes it has no evidence for. Their ablations put roughly a
quarter of end-to-end quality on having that evidence — and another quarter on
selecting it by *relevance* (backward-slicing from the failure) rather than by
position, which is the direction this channel still has to grow.

The deterministic correction regex in `turn-pair-core` is a
*ranking signal only* — it enriches pairs it matches with a `note=` hint — but
it must never *gate* what the synthesizer is allowed to see. Every pair carries
a truncated verbatim user-text snippet in the digest; pairs the regex misses are
still visible to the session-level LLM. The un-gating ensures that recall is
not bounded by regex coverage.

The same discipline governs the **rebuttal** candidate. The deterministic layer
matches the *wording* of a dispute ("that's wrong", "that flag doesn't exist")
and marks the turn as a candidate; it does not reclassify the turn away from
the correction it already was. A turn whose wording is an instruction — "I told
you to use X" — stays a **correction** and never becomes a rebuttal, because
the two words mean different things about the conversation. A model then reads
the turn and confirms or rejects the candidate, so a wording match that turns
out to be a method dispute never becomes a finding. The deterministic layer
proposes; the model disposes; nothing is gated on the pattern having fired.

The **apology** is the mirror image, and it is found the other way round. It
lives in the assistant's response text, and the analyzer that reads the
assistant's own words only runs on turns with a substantive thinking trace — a
model that never reasoned is never analysed there. An apology therefore gets a
second way in: a cheap deterministic match on the response text
("sorry", "apologi[sz]e", "my mistake", "I was wrong") admits the turn to the
analyzer, which then grades the apology and validates its quote against the
response verbatim. The match is a **gate for scrutiny**, never a finding: it
widens which turns are read, and what is stored is still what the model reports
and the quote check confirms.

### Synthesis enumerates exhaustively; volume managed by display-time grouping

The reduce prompt must not prune or merge distinct friction during generation.
Instead of asking the model to "prefer a few" proposals, the synthesis contract
requires it to **enumerate** every distinct friction point as a textual gradient
(description, what_to_change, evidence, severity) and then emit one proposal
per enumerated point. Reinforcement proposals may also be emitted for positive
patterns worth preserving. Overlapping or redundant proposals are acceptable;
deduplication is a downstream concern handled at display time, not at synthesis
time. This ensures recall does not fall as a session gets longer: every distinct
friction surface is preserved regardless of how many there are, and the human
(or AI agent) reviewing the output can group and prioritise rather than having
the model silently drop signals. The enrichment cap for high-signal turns must
also scale with session length so that long sessions are not under-enriched;
a hard ceiling still bounds cost.

That downstream step is **display-time grouping** (issue #107): the listing
surfaces walk the finished graph backwards — a proposal's source node's
`consumes` edges to the upstream nodes it was built from, and those nodes'
`produces` edges to the proposals they yielded — and nest each lower-level
proposal beneath the higher-level proposal that generalises it. No new analysis,
nothing dropped or suppressed; the list just stops being flat, so a general
proposal reads as "the pattern, with its instances" instead of arriving as an
unrelated duplicate of what it summarises. The grouping is a view over the
current result set, which keeps it cheap and reversible:

- **Partial support** nests whatever resolves within the listing. A
  generaliser usually covers more evidence than its nested instances (only
  some consumed nodes produced listed proposals); nesting records provenance,
  not full coverage, and `prospect show <id>` still carries the rest.
- **Multi-parent support shows the child under every parent.** One upstream
  node can feed several generalisers; existence stays additive, because hiding
  a child under only its first parent would leave another reader without its
  instance evidence. The cost is that such a child appears twice.
- A proposal whose parent falls outside the current filters renders ungrouped:
  it belongs to this view even when its parent belongs to another one.
- Machine-readable output gains the same structure (`supports`, present only
  when non-empty), so ungrouped rows keep their exact prior shape.
- Grouping is one hop (direct consumption) — today's shipped analyzers relate
  at two altitudes: `session-overview`'s synthesis over the deterministic
  session-level detectors (failure modes, context economy, …) whose nodes carry
  proposals of their own. Per-turn nodes carry signals, not proposals, so
  deeper traversal buys nothing yet.

### Model access through the host platform, with a test seam

All model calls go through one seam that, in production, defers to the host agent
platform's own provider system. The system does not embed provider SDKs, manage
its own keys, or talk to a local model server. The reason is to have exactly one
place where models and credentials are configured — the same place the user
already manages them — and to avoid drift between this tool and its host. That
same seam accepts a deterministic stand-in for testing, so the analysis logic can
be verified end to end without a network, a key, or any nondeterminism.

### Proposals are materialised from their source

Proposals are synthesised inside session-level analysis but then lifted into a
dedicated, fast store for review, each carrying an evidence trail back to the
conversation. A proposal's identity is its **input key**, derived from the
content-addressed **output key** of the node that produced it plus its ordinal
in that node's output — never from the model's free-text title, path, or
severity. So re-materialising the same node is idempotent (it never double-
inserts), but two genuinely distinct sources — a different session, or a revised
version — keep their proposals separately. Because identity is the input key
alone (independent of status), a proposal is materialised **exactly once** and is
never re-created in the *open* state after a human has decided it — the decision
is preserved across every later recompute. Overlapping suggestions across
sessions are intentionally retained rather than collapsed: the review step is
expected to be consumed with the help of an AI agent that sees the whole
picture, so the listing simply groups proposals per session and ranks them
by confidence. The reason identity is anchored to the source rather than the
wording is that an idempotency key must be a function of *inputs*; the LLM's
output never feeds it, it only flows into a downstream consumer's source
reference via the output key.

---

### Human decisions are external input, not derived analysis

When a human accepts or rejects a proposal, that verdict — with its rationale,
disposition, and a note of what was actually changed — is recorded in an
append-only decision log keyed by the proposal's content-addressed input key.
Decisions sit on the *input* side of the system, alongside conversation
messages: they are never analysis nodes, never participate in a proposal's
identity, and the latest decision for an input key is authoritative. Keying on
the input key (rather than a row id) is what makes a decision durable: wipe the
database, re-sync, re-analyse, and the same proposal is regenerated with the
same input key, so its decision re-attaches automatically. This decision corpus
is the gold-label training signal for a future meta-analyzer, which consumes it
as a source (folding the decisions into *its* identity, exactly as a turn-pair
analyzer folds in messages) and proposes changes to analyzer prompts, config, or
standing instructions so that future proposals are higher quality.

The decision log is more than durable memory: it is the **event source** that
makes the one mutable thing in the system — `proposals.status` — reconstructible
at a point in time. Replaying `proposal_decisions WHERE decided_at <= T` and
taking the latest per `proposal_input_key` yields every proposal's status as of
`T`; a proposal with no decision by `T` was `open` at `T`. This is what makes an
`--as-of` view of proposals honest rather than a leak of the current state into
the past.

### Point-in-time (`--as-of`) reads

Because the graph is append-only, **"the graph as of T" is simply the nodes with
`created_at <= T`** — no snapshots, no history table. Read commands accept
`--as-of <timestamp>` (an ISO instant or a relative duration like `7d`) and,
for an exact and unambiguous alternative, `--as-of-run <id>` (the run's recorded
`finished_at` boundary, preferred because nodes written concurrently within a
run can interleave and a mid-run instant yields a partial view). An as-of view
is always labelled as a *view*, never presented as current state.

`prospect diff` builds on these reads to compare nodes across versions (`--unit`),
runs (`--runs`), and points in time (`--as-of`). Because identities are
content-addressed, a diff is attributable: same `input_key` with a different
`output_key` means the identical recipe produced a different conclusion, while a
different `input_key` lets the analyzer version, config fingerprint, or source
set explain *why* the recipe moved.

---

## 4. Invariants

These statements must always hold. If a change would violate one, the change is
wrong.

- Rendering an output writes nothing. No node, run, edge, proposal or decision
  is created by producing an artifact, so an output can be re-rendered any
  number of times without touching history, and no output can be a step in
  analysis.
- A node, once written, is never modified or deleted. **Retraction** is how the
  invariant is enforced rather than merely expected: `prospect gc` sets a
  `retracted_at` tombstone (with a `retracted_by_run` provenance) instead of
  issuing a `DELETE`, so the node and its history remain and as-of reads still
  see it before its retraction. Ordinary reads go through the `live_nodes` view
  (`retracted_at IS NULL`) — aggregates through `current_nodes`, its
  current-generation subset; a retracted node is absent from live reads and from
  scanning, so its unit classifies `missing` and is recomputed. Retraction is
  reversible (`retract --undo` clears the column) and only a deliberate
  `purge --retracted-before <ts>` physically reclaims the space. A retracted
  node is still verified — its content must still hash correctly.
- Every relationship is an edge with a valid kind and a valid target type; no
  relationships are stored anywhere else.
- A node's identity equals its recipe fingerprint — analyzer, version, config,
  and inputs; two nodes with the same recipe never both exist.
- The analyzer's shipped logic, default prompt, and default tier are represented
  by its version; everything the user sets, including the resolved model, is
  config. The version is graded major/minor by the author; config is never
  graded. An analyzer that uses no model has no model in its identity.
- Re-running analysis without changing the version, config, or inputs produces no
  new nodes.
- Improving an analyzer means a new version and new nodes; existing nodes for the
  old version remain and stay reachable through lineage.
- A node a run writes revises the current nodes of its subject, so each subject
  has at most one current node, unless its plan leaves the subject ambiguous.
- An analyzer reads only the conversation, its own nodes, and the nodes of its
  declared dependencies. A corpus-scoped analyzer may read those dependency nodes
  across every session, but never a dependency it did not declare.
- The learned lexicon only ever *widens* detection. No pre-existing path to
  friction may be made conditional on a word being in it.
- Sessions are read-only; the system never writes to the conversation record.
- A proposal can always be traced, via edges, back to the conversation evidence
  that justifies it.
- The system proposes changes to steering artifacts; it never applies them
  itself.
- A human decision is external input: it is append-only, keyed by the proposal's
  input key, never an analysis node, and never part of a proposal's identity. A
  proposal materialises exactly once per input key, so a recorded decision is
  never lost to recompute.

---

## 5. Boundaries and non-goals

To keep the system focused, the following are explicitly *not* part of it:

- **No automatic editing of steering artifacts.** The system surfaces proposals;
  acting on them is a human decision.
- **No eager deletion of superseded analysis.** Old versions are kept for
  comparison; reclaiming space, if ever needed, is a separate, deliberate act
  (`prospect gc` is that deliberate act — a single supported inverse for a run
  or an analyzer that removes the nodes, both edge directions, and the
  proposals materialised from them, in one transaction, while never touching
  human decisions).
- **No bespoke model or credential management.** Model access is delegated to the
  host platform; tiers abstract concrete models.
- **No cross-session meta-analysis as a first concern.** The unit of analysis is a
  session; broader pattern-finding builds on top of that later. **Success/failure
  contrast** is in scope both within-session and cross-session (a session may
  reference smooth sibling sessions in the same repo as negative examples, folded
  into its source set so identity stays content-addressed); cross-session proposal
  consolidation/dedup is still out of scope.
- **No real session data inside the project.** All test material is hand-written
  synthetic conversation; real user sessions never enter source, tests, history,
  or build artifacts.

---

## 6. How to think about a change

When extending this system, ask in order:

1. **Which concept am I touching?** Name it using the ubiquitous language above.
   If you find yourself needing a term that isn't here, that's a signal to define
   it here first.
2. **Does it preserve append-only and edge-only relationships?** If a change wants
   to mutate a node or hide a relationship, reconsider.
3. **Does identity still equal the recipe?** If a change affects a node's content,
   make sure it also affects the recipe, so idempotency and invalidation stay
   honest.
4. **Is the work still discoverable by scanning?** New analysis must be something
   a scan can classify as missing, stale, or current — not something tracked by
   side state.
5. **Is the evidence trail intact?** Any new node that informs a proposal must be
   reachable, by edges, from that proposal back to the conversation.
6. **Does a clean session still produce output?** A session with no friction is a
   first-class analysis subject. A change that would make the pipeline skip or
   produce nothing for a clean session is a recall regression.

Hold to these and the system stays what it is meant to be: a trustworthy,
cheaply-recomputable engine that turns the friction in past agent conversations
into clear, evidence-backed suggestions for making the next conversation better.

---

## 7. Supporting literature

The architectural bets above were made before this work was published and are
recorded here because it corroborates them. None of it is a dependency; the
value is being able to tell which choices have external support, which have
only our own reasoning, and where the literature says we are still short.

- **Zhao et al. (2023), ExpeL: Experiential Learning of LLM Agents.**
  Comparing successful against failed trajectories is what produces usable
  insight; summarising one side alone is not enough. → *Success/failure
  contrast*, positive signals, reinforcement proposals.

- **Dubey (2026), Real-Time Detection and Repair of LLM Agent Failures**
  ([arXiv:2608.02464](https://arxiv.org/abs/2608.02464)). Deterministic,
  label-free checks beat a trained monitor on the same corpus — 60% detection
  (96% with a coverage check) at zero false positives, against 54% at a 17%
  false-alarm rate — and transfer across model families where the learned
  monitor does not. Its failure taxonomy names looping and tool-cascade, which
  the trajectory analyzer detects. → *Deterministic first, language model
  second*; trajectory analysis; the one-class framing of contrast.
  **Where it says we are short:** we detect none of goal drift, fabrication,
  silent abort, or contract violation, and nothing in the pipeline accumulates
  friction across turns, so gradual drift trips no threshold.

- **DebugRepair (2026)**
  ([arXiv:2604.19305](https://arxiv.org/abs/2604.19305)). Outcome-level
  symptoms under-determine root cause; evidence must be intermediate, and it
  must be selected by relevance rather than by position. → *Tool arguments and
  error payloads are first-class evidence*.
  **Where it says we are short:** our evidence is capped positionally, not
  sliced back from the failure to what actually determined it.

- **Scaling Test-Time Compute for Agentic Coding (2026)**
  ([arXiv:2604.16529](https://arxiv.org/abs/2604.16529)). Selection among
  long-horizon trajectories works by structured *comparison* of compact
  summaries, not by asking a model to score them. → *Replay validation*, and
  the refusal to rank on a model's self-rating.
  **Where we go further:** replay validation is counterfactual rather than
  comparative — it injects the candidate rule and checks whether the friction
  flips, which grounds a proposal in isolation instead of only against its
  rivals.

- **SWE-Replay (2026)**
  ([arXiv:2601.22129](https://arxiv.org/abs/2601.22129)). Filter trajectories by
  outcome before mining them; a cheap deterministic selector beat an
  LLM-as-a-judge at lower cost. → *Deterministic first*; success/failure
  contrast.
  **Where it says we are short:** a session's ending label is coarse and
  rule-based, and nothing filters or weights proposals by it yet.

- **Chen et al. (2026), Process-Centric Analysis of Agentic Software Systems
  (Graphectory)**, OOPSLA
  ([arXiv:2512.02393](https://arxiv.org/abs/2512.02393)). Trajectories should
  be evaluated by process, not just outcome: Graphectory encodes actions as
  nodes with temporal *and* structural (directory ↦ file ↦ block) edges, and
  Langutory compresses the phase sequence into a run-length-encoded language
  (L₅P₅LPV). Process-centric metrics (node/temporal-edge/loop counts,
  structural breadth) separate resolved from unresolved trajectories; resolved
  runs follow coherent localization→patching→validation flows and end in
  validation, while unresolved ones show chaotic or backtracking phase
  transitions; even successful runs carry inefficiency anti-patterns
  (RepeatedView, ZoomOut, OverlyDeepZoom, UnresolvedRetry, and the editor
  failure modes StrNotFound / NoEffectEdit / AmbiguousTarget). →
  *Deterministic first, language model second* (all analyses are rule-based,
  no per-trajectory LLM); *Tool arguments and error payloads are first-class
  evidence* (the graph is built from normalised tool-call arguments);
  trajectory analysis; success/failure contrast.
  **Where it says we are short:** its structural-edge dimension (navigation
  depth, ZoomOut/OverlyDeepZoom/Scroll, RepeatedView) has no analogue here —
  `files-in-play` tracks the flat set of touched paths, not the shape of
  navigation; its strategy-change analysis (shortcut/backtrack with
  outcome attribution) and cross-trajectory shared-strategy mining (GSP over
  phase sequences) are the explanation half of plan compliance that the
  phase-trajectory and plan-compliance analyzers do not yet compute; and its
  NoEffectEdit editor mode (old string == new string) is silent — no error
  text for `failure-modes` to match.

- **LivePlan (2026), Online Monitoring and Corrective Steering of
  Programming Agents**
  ([arXiv:2608.06701](https://arxiv.org/abs/2608.06701)). LivePlan is the
  *online intervention* extension of the Graphectory representation (Chen
  et al. 2026, entry above); it takes the same trajectory graph and adds a
  live monitor. A deterministic,
  rule-based monitor detects *behavioral drift* over a trajectory (Graphectory
  back-edges for repetition/oscillation, Langutory phase sequences for plan
  violation and stagnation) and only then consults an advisor LLM for a single
  next-step correction. Its ablation shows event-triggered advice beats
  periodic advice despite *fewer* interventions — misleading advice is worse
  than no advice, so an LLM asked to judge is the weak link. → *Deterministic
  first, language model second*; selective escalation; *Tool arguments and
  error payloads are first-class evidence*; trajectory analysis (stuck-loop,
  oscillation).
  **Where it says we are short:** its Langutory phase representation detects
  *plan violation* (premature patching, skip validation), *long stagnation*, and
  *thought oscillation* — none of which we detect, and nothing here accumulates
  friction across turns so gradual drift trips no threshold. Its
  plan-compliance score (PPC/POC/PPF/PC) deterministically separates resolved
  from unresolved trajectories, which is the session outcome label we still
  lack. Its advisor slices the trajectory *from the last trigger* (event-centered),
  where our evidence is capped positionally.

- **Zhang et al. (2026), Re-TRAC: REcursive TRAjectory Compression for Deep
  Search Agents**
  ([arXiv:2602.02486](https://arxiv.org/abs/2602.02486)). Compressing a
  trajectory into structured state uses a fixed specification C before any
  language model sees it, and its failure taxonomy for incomplete branch
  exploration was derived by classifying failed trajectories before building
  machinery against those classes; pass@k ≫ pass@1 motivates mining multiple
  trajectories rather than trusting one. Its audit facets (uncompleted
  proposals, discarded possibilities) are extractable only because leads live
  in tool output. → *Deterministic first, language model second*;
  *Success/failure contrast*; *Tool arguments and error payloads are
  first-class evidence*.
  **Where it says we are short:** nothing here carries state across runs or
  sessions, so redundant exploration across trajectories (#145) trips no
  detector, and we never grade whether compaction summaries preserve what
  mattered.
