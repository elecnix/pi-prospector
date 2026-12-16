# pi-prospector

## Start here: read DESIGN.md first

Before writing or reviewing any code in this repo, read **`DESIGN.md`** at the
repository root. It is the single source of truth for *what this system is* and
*why it is shaped the way it is* — and it will save you from the most expensive
mistakes you can make here.

This is not an ordinary codebase. It is an **append-only analysis graph** with
idempotent, recipe-addressed nodes, typed-edge relationships, scan-based
incremental recomputation, and versioned lineage. Those are load-bearing
invariants, not stylistic preferences: a change that looks harmless in isolation
(mutating a node, hiding a relationship outside the edge table, leaving identity
out of the recipe, tracking progress in side state) can quietly break
traceability or idempotency across the whole system. DESIGN.md tells you which
invariants must hold and gives you a checklist for evaluating any change against
them.

It also fixes a **ubiquitous language** — precise, one-meaning definitions for
every core concept (session, pair, analysis node, node/edge kinds, recipe and
input hash, scan, unit status, run modes, lineage, model tiers, proposal
lifecycle). Use exactly these words with exactly these meanings in code, commits,
comments, and discussion. When you and the code agree on vocabulary, you stop
guessing what `stale`, `revises`, or `consumes` mean and start reasoning
correctly the first time. If you reach for a concept the glossary doesn't name,
define it there before you build it.

In short: a few minutes in DESIGN.md is the difference between contributing
*with* the architecture and accidentally fighting it. Read it, then come back
for the operational rules below.

## Session data safety

`~/.pi/agent/sessions/` is read-only. Never write, delete, or move session files. Before running sync for the first time, back up your sessions manually (e.g. `tar czf ~/prospector-backup/sessions-$(date +%Y%m%d).tgz ~/.pi/agent/sessions/`). pi-prospector does not create this backup for you.

No personal session content in source code, tests, git history, or CI artifacts. Test fixtures must be hand-written synthetic JSONL with no real user data.

## Type safety

TypeBox for all data shapes. No bare `interface` or `type` declarations. Every shape is a `Type.Object({...})` schema, types derived via `Static<typeof Schema>`. This includes session entries, database rows, CLI params, LLM responses, and config.

## Testing

- Unit tests: pure functions, no deps. Mock nothing.
- Component tests: real SQLite (temp file), fixture JSONL files, mocked LLM calls. Test full sync→analyze→proposal flows end-to-end.
- No evals in v1. LLM quality is subjective; tests verify structure, not proposal quality.
- Runner: `node:test` + `node:assert`. No test frameworks.
- Fixtures in `tests/fixtures/`. Hand-written, deterministic, version-controlled. No real session data — synthetic only.

## Matchers

A matcher names every form of the construct it reads, and a test covers each
form: every base a pull request can target, every template a producer can
emit, the direct path and the symlinked one, the shell wrappers a command
really arrives in. A matcher tested against one form only is the bug, not the
edge case.

The caller's guarantee lives in the type, or in a check at the boundary that
receives the input. A function that takes argv takes a list of tokens; a
function that prices a month of usage carries the unit in its type.

## Integration tests

`test/integration/test-commands.ts` exercises the real pipeline end-to-end without a Pi runtime: it syncs fixtures, runs the analyzer framework with a deterministic mock LLM, and asserts the analysis graph, materialised proposals, idempotent re-runs, revise-mode version lineage, and the proposal lifecycle (accept/reject). Run it with `node --import tsx test/integration/test-commands.ts`, or via the wrapper `test/integration/run-integration.sh`.

- Real SQLite (temp file), hand-written synthetic fixtures, mock LLM caller.
- No real API keys, no network, no real Pi session — the mock LLM is injected via the framework's LLM seam, not an HTTP server.

## CI

GitHub Actions on every push and pull request to `main`.

1. `test` — matrix on Node 22 (Pi's minimum) and 24 (current); runs `npm test` (unit + component, mock LLM).
2. `check` — Node 22; runs `npm run check` (`tsc --noEmit`). Green tests do not imply this passes: a code path no test exercises is invisible to the suite and visible to the typechecker.
3. `integration-test` — Node 22; runs `node --import tsx test/integration/test-commands.ts` (full pipeline, mock LLM). Runs only after `test`.
4. `dupdelta` and `pr-body-format` — pull requests only; report duplication introduced by the diff and flag a PR description that renders badly. Neither fails the build.

Every job carries a `timeout-minutes`, and pull requests run under a `concurrency` group that supersedes the previous run. Both exist because runners are a fixed pool: a test file that leaks a handle never exits, and three such jobs are this repo's whole allocation.

## Code organization

- `src/sync/` — session scanning and parsing (no LLM).
- `src/db/` — all SQL lives here, nowhere else. Conversation and proposal queries in `db/queries.ts`; analysis-graph queries (nodes, edges, runs, configs, lineage) in `db/analysis-queries.ts`. Schema and the single migration in `db/schema.ts`. The current-generation predicate (a live node no live node `revises`) in `db/current-generation.ts`, shared by the `current_nodes` view and the as-of aggregates. Don't carry dead schema forward: when a column is no longer read, drop it in the migration rather than writing it "for compatibility".
- `src/sync/claude-extras.ts`, `src/db/extras-queries.ts`, `src/sync/claude-rebuild.ts` and `src/sync/claude-export.ts` — what a Claude Code record carries that no message column holds (#400), and the export that rebuilds a transcript from it. The tables (`message_extras`, `session_events`) name no harness, so another source can fill them: the Claude-specific parsing stays in `claude-extras.ts`. Never store a value a column already holds. A change to what the Claude parser stores updates the rebuild and its re-parse tests in the same pull request.
- `src/sync/wire-pieces.ts`, `src/sync/wire-store.ts`, `src/sync/wire-codec.ts` and `src/db/wire-queries.ts`: the wire store, where a source keeps the request and response bodies it recorded (`ParsedSession.wire`). `wire-pieces.ts` performs the pure, byte-exact cut of a body into pieces. `wire-store.ts` stores each record as a difference from the earlier record of its chain, and reads it back checked against its SHA-256. A change to the cut affects how the store writes new records, but never how it reads stored ones, because a layout references its blocks by hash.
- `src/sync/twins.ts` and `src/db/twin-queries.ts`: twins. Sync stores once, as a link, each secondary source's session that a primary source also recorded. `twin-queries.ts` holds the key rules, the tables and the removal of a copy. `twins.ts` matches each session as it reads it, and runs the sweep that drops the copies stored before their twin arrived.
- `src/sync/codex-parser.ts` — the Codex rollout line parser: the one place that knows Codex's own vocabulary (the two rollout formats, the generation boundary a `token_usage_record` closes, the content kinds that mark a human turn). `src/sync/sources/codex/index.ts` is the adapter over it.
- `src/sync/sources/opencode/index.ts` — OpenCode's sessions, read from its `opencode.db` (opened read-only), one session unit per session row. `src/sync/sources/cline/index.ts` — Cline's sessions, one `<id>.messages.json` per session or child agent. `src/sync/project.ts` — the project of a session whose host records only the directory it ran in.
- `src/analyze/` — the analyzer framework. `framework.ts` (register / scan / run), `types.ts` (TypeBox schemas), `input-hash.ts` (recipe + idempotency hashing), `edge-kinds.ts` (typed-edge vocabulary and validation), `model-tiers.ts`, `proposal-materializer.ts`, `defaults.ts` (default analyzer registration). The LLM seam is `pi-llm.ts` (production, via Pi's provider system) and `mock-llm.ts` (deterministic test double).
- `src/analyze/lineage.ts` — lineage by subject: which current nodes a new node revises, and the one-time lineage repair that `prospect analyze` runs. An analyzer that plans several units on one anchor names each unit's `subject` and sets `subjectOfNode`, or its units keep the lineage of their source set.
- `src/analyze/shell-statements.ts` — the statements one shell command runs, split on `&&`, `||`, `;`, a background `&` and newlines after heredocs and quotes are removed. `tool-stream.ts` groups calls into steps with `toolSteps`, by the provider message id. The `tool-batching` analyzer reads both.
- `src/analyze/tool-stream.ts` — the session's action stream: tool calls paired with their results by tool-call id, plus the generations that failed. Shared by every analyzer that reads what the agent did, so they cannot disagree about it.
- `src/analyze/analyzers/<id>/` — one directory per analyzer (`turn-pair-core`, `turn-pair-llm`, `session-overview`, `rule-restatement`, `tool-trajectory`, `failure-modes`, `secret-leak`), each with `index.ts`, its prompt(s), and `config.ts`.
- `src/analyze/message-origin.ts` and `src/analyze/analyzers/message-origin/`: who wrote each user-role message (`typed`, `pasted`, `agent`, `notification`). The module contains the ordered rules and is pure. The analyzer runs them first and sends only the undecided remainder to a decision model, through `decision.ts`. Add a rule there, with a unit test, before adding any other way to tell a person's words from a machine's.
- `src/analyze/analyzers/failure-modes/classes.ts` — the failure-class catalogue: every kind of problem the system can name, its remedy, and the hand-verified packages that address it. **This is the only place a package name may come from.** Adding a new kind of problem means adding an entry here, not writing another detector; adding a package means verifying it against the registry first and recording the version and licence you checked.
- `src/analyze/metrics/` — the metric-definition registry. Each analyzer declares its metrics in a `metrics.ts` beside its code (id, definition, measurement class, unit, denominator, limits, series breaks), and `registry.ts` collects them. `prospect metrics` renders them. An analyzer without definitions is listed in `METRICS_PENDING`, and `tests/unit/metrics-registry.test.ts` keeps that list exact. A change to what an analyzer measures, or a version bump that moves a series, updates its `metrics.ts` in the same pull request. A definition holds no counts from a real corpus.
- `src/commands/` — Pi slash commands and the `prospect` tool. `registry.ts` is the command table (name, description, `--prospect` alias, and the `load` that imports the implementation) and `tool-schema.ts` holds the tool's metadata; `src/index.ts` imports only those, because **everything it imports statically is transpiled on every `pi` start** (#292). A command's implementation therefore sits behind a dynamic `import()` and loads on first use — a module that a command imports is never paid for at startup. Adding a file to the startup surface is a deliberate act: `tests/unit/eager-graph.test.ts` walks the static imports from `src/index.ts` and fails on anything outside that surface.
- `src/cli.ts` and `bin/prospect.js` — the standalone `prospect` executable, which runs a command from the command table under plain Node. `src/pi-host.ts` imports pi's packages from the `pi` on PATH when this package runs outside pi, so LLM analyzers reach pi's models and credentials. `bin/host-packages.mjs` is a resolve hook that does the same for packages pi provides to extensions, like `typebox`. They stay optional peers (#297), so an installed copy of this package doesn't have them.
- `src/telemetry/` — opt-in anonymous usage reports (#290), sent to a deployment of [usage-tracker](https://github.com/elecnix/usage-tracker). `schema.ts` is the report schema and the only list of values a report may carry. `register.ts` is on the startup surface and only adds a `session_start` listener. The consent question, the report builder, and the send load behind a dynamic import. The report's SQL is in `src/db/telemetry-queries.ts`. A report may only carry numbers and values from a fixed list: no session ids, paths, titles, or custom analyzer ids.
- `telemetry/` — `tracker-version` pins the usage-tracker release, and `tracker.config.json` lists what the tracker accepts from pi-prospector. `tests/unit/telemetry-config.test.ts` keeps the config in step with `schema.ts`, so adding an analyzer means adding its id to both. `.github/workflows/deploy-telemetry.yml` deploys the tracker when either file changes on main.
- `src/fingerprint/` — the corpus fingerprint (`prospect fingerprint`). `contributor.ts` defines the contributor interface (an analyzer lists its sections in `Analyzer.fingerprint`, exported from `fingerprint.ts` beside its `index.ts`), `schema.ts` composes the strict schema from the contributors and fixes the header, `guard.ts` applies the minimum group size (5), `build.ts` iterates the contributors, `renderers.ts` is the table of output formats, and `registry.ts` gathers the contributors. Its SQL is in `src/db/fingerprint-queries.ts`. It is a read: no node, run, or edge is written. A new measure kind or distribution unit is added in `contributor.ts`, `schema.ts` and `build.ts` only after `DESIGN.md` names the value shareable.
- `src/config.ts` — config loading with env overrides (`PROSPECTOR_DB_PATH`, `PROSPECTOR_SESSIONS_DIR`, `PROSPECTOR_CONFIG`).
- `src/types.ts` — shared TypeBox schemas.

See `DESIGN.md` for the concepts these modules implement and the ubiquitous language to use when naming them.

## Code style

- ESM, strict TypeScript, `noUncheckedIndexedAccess`. No `any`.
- Errors thrown with messages, no silent catches.
- Commit messages: `scope: short imperative`, e.g. `sync: parse compactionSummary entries`.
