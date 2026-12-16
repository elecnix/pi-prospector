import * as os from "node:os";
import { BUSY_TIMEOUT_MS, type AsyncDatabase } from "./async-db.js";
import { migrateDecisionsToAssertions } from "./assertions.js";
import { NOT_REVISED_LIVE, NOT_MUTED_LIVE } from "./current-generation.js";
import { ensureTermIndex } from "./keyword-queries.js";
import { ensureTwinKeys } from "./twin-queries.js";
import { isChildRunSessionPath, parentKindOf, parentSessionFromRunPath } from "../sync/pi-naming.js";
import { repairCodexParents } from "../sync/sources/codex/parent-link.js";

/**
 * Schema for pi-prospector.
 *
 * A single, clean migration creates everything in its final form — there is no
 * incremental ALTER/backfill machinery, because the database is disposable and
 * always rebuilt from session transcripts (`/prospect-sync`).
 *
 * Tables:
 *   sessions, messages, messages_fts   — the read-only session index
 *   session_terms, term_sessions       — each session's terms and each term's session count (keywords)
 *   background_tasks                   — when a backgrounded tool call really finished
 *   proposals_fts                      — full-text over the proposal store (search)
 *   subagent_runs                      — child-run artifact metadata, joined by project
 *   proposals                          — materialised, user-reviewable proposals
 *   proposal_decisions                 — append-only human accept/reject + rationale
 *   remediations                       — one human action addressing many proposals
 *   analyzer_defs / _versions          — analyzer identity and code releases
 *   prompt_registry                    — content-addressed prompt store
 *   analyzer_configs                   — content-addressed config store
 *   analysis_runs                      — execution provenance (informational)
 *   analysis_nodes                     — append-only analysis artifacts
 *   analysis_edges                     — the typed relationship graph
 */
export async function migrate(db: AsyncDatabase): Promise<void> {
	await enableWal(db);
	// Foreign keys are switched off for the migration's length. It rebuilds tables
	// (`analysis_nodes`, `proposals`) by copying rows into a new table and dropping
	// the old one, and `analysis_edges` may reference node ids that an earlier
	// rebuild left behind; with the checks on, the DROP fails. SQLite documents this
	// switch as a no-op inside a transaction, so it sits outside the one below.
	await db.pragma("foreign_keys = OFF");
	try {
		await db.transaction(() => migrateSchema(db), { immediate: true })();
	} finally {
		await db.pragma("foreign_keys = ON");
	}
}

/**
 * Switch the database to WAL, waiting out a connection that is converting it at
 * the same moment.
 *
 * A journal-mode change takes the database's exclusive lock, and SQLite answers
 * `SQLITE_BUSY` instead of invoking the busy timeout for it: a second process
 * that opens a brand-new file while the first holds its migration's lock is
 * refused at once, not after `BUSY_TIMEOUT_MS`. The conversion is written into
 * the file, so only the first opens of a database ever retry; afterwards
 * `PRAGMA journal_mode = WAL` reads the stored mode and returns it.
 */
async function enableWal(db: AsyncDatabase): Promise<void> {
	const deadline = Date.now() + BUSY_TIMEOUT_MS;
	for (;;) {
		try {
			await db.pragma("journal_mode = WAL");
			return;
		} catch (err) {
			if ((err as { code?: string }).code !== "SQLITE_BUSY" || Date.now() >= deadline) throw err;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}
}

/**
 * The migration proper, run inside one `BEGIN IMMEDIATE` transaction: every object
 * creation is after its `DROP ... IF EXISTS`, and the write lock makes the run
 * atomic against another connection opening the same database.
 *
 * `CREATE VIEW` and `CREATE TRIGGER` have no `IF NOT EXISTS` form, so the drop and
 * create of `live_nodes`, `current_nodes` and the FTS triggers cannot be made
 * idempotent on their own. Run statement by statement, two processes that open the
 * database at the same moment interleave them — one drops, the other creates, the
 * first creates and fails with "view live_nodes already exists". Taking the write
 * lock before the first statement means the second process waits on the busy
 * timeout and then replays the whole, already-applied migration, which is harmless
 * because every step is idempotent or guarded by the data it reads.
 */
async function migrateSchema(db: AsyncDatabase): Promise<void> {
	// Create tables in dependency order (messages depends on sessions, etc.)
	// Use IF NOT EXISTS for idempotency. Schema evolution handled below.
	await db.exec(`
		-- ───────────────────────── session index ─────────────────────────

		CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY,
			file_path TEXT NOT NULL,
			project TEXT NOT NULL DEFAULT '',
			source TEXT NOT NULL DEFAULT 'pi',
			-- The machine that wrote the session. '' on a row indexed before this column
			-- existed: those sessions are not re-read, because a full re-import costs a
			-- model run per session and the attribution is worth little against that.
			host TEXT NOT NULL DEFAULT '',
			cwd TEXT NOT NULL DEFAULT '',
			parent_session TEXT,
			-- What the parent link records: 'fork' (a pi fork, which copies the parent's
			-- history) or 'child' (a child agent's session). NULL with no parent.
			parent_kind TEXT CHECK (parent_kind IN ('fork', 'child')),
			-- The human-readable session name from the host's session_info record
			-- (Pi) or AI title (Claude), for display in reports. NULL when the
			-- transcript recorded none — never an empty string.
			name TEXT,
			started_at TEXT,
			last_line INTEGER NOT NULL DEFAULT 0,
			last_modified REAL NOT NULL DEFAULT 0,
			analyzed_at TEXT,
			-- message_count at the last clean analysis. A session whose count has
			-- grown since then still has work: the units its new messages add. NULL
			-- means it was analysed before this column existed — re-scanned once.
			analyzed_message_count INTEGER,
			message_count INTEGER NOT NULL DEFAULT 0,
			branch_count INTEGER NOT NULL DEFAULT 0,
			-- Active tool set carried by the session (NOT backfillable — see
			-- DESIGN). NULL = UNKNOWN (never captured); '[]' = captured & empty;
			-- otherwise a JSON ToolInventory. Never infer "no tools" from NULL.
			tool_inventory TEXT
		);

		CREATE TABLE IF NOT EXISTS messages (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			source TEXT NOT NULL DEFAULT 'pi',
			parent_id TEXT,
			timestamp TEXT,
			role TEXT NOT NULL,
			content_text TEXT,
			content_thinking TEXT,
			tool_calls TEXT,
			tool_results TEXT,
			usage TEXT,
			content_hash TEXT,
			model TEXT,
			cost_usd REAL,
			provider_message_id TEXT,
			-- How an assistant generation ended, and why it failed when it did.
			-- A *turn failure* (stop_reason = 'error') is the class of problem the
			-- rest of the index could not see: the tokens were billed and nothing
			-- usable came back. error_message is stored verbatim; classifying it
			-- is an analyzer's job, not the ingest layer's.
			stop_reason TEXT,
			error_message TEXT,
			FOREIGN KEY (session_id) REFERENCES sessions(id)
		);

		-- ───────────────────────── background tasks ─────────────────────────
		-- When a tool call is run in the background (run_in_background Bash, a
		-- Workflow, an Agent), the transcript's tool result for it is only an
		-- acknowledgement: the call returns at once and the work continues. The
		-- real end is a separate "queue-operation" record carrying a
		-- <task-notification> that names the backgrounded call's tool-use id.
		-- Without this row a background call times as near-instant, and the wait
		-- on it is invisible (issue #306).
		--
		-- One row per (session, tool_use_id). The tool-use id is the join key to
		-- the call; the harness's own task id is kept beside it because a task
		-- id is what a human reads. "status" is the harness's verdict verbatim
		-- (completed | failed | killed | …) — whether a "completed" task
		-- *succeeded* is a separate question this table does not answer.
		CREATE TABLE IF NOT EXISTS background_tasks (
			session_id TEXT NOT NULL,
			tool_use_id TEXT NOT NULL,
			task_id TEXT,
			completed_at TEXT NOT NULL,
			status TEXT,
			summary TEXT,
			PRIMARY KEY (session_id, tool_use_id),
			FOREIGN KEY (session_id) REFERENCES sessions(id)
		);

		-- ───────────────────────── session extras ─────────────────────────
		-- What the source carried that no column above holds, so a transcript can be
		-- rebuilt from the index (issue #400). Neither table names a harness: the
		-- vocabulary in a kind or a payload is the source's own. Additive: both are new
		-- and nothing existing is read or rewritten. A value already in a column of
		-- messages or sessions is not stored again here.
		--
		-- One row per message: its line in the source file, and a JSON object with the
		-- ordered content blocks (kind and text length, so content_text and
		-- content_thinking split back into blocks), the record fields the parser drops
		-- (only those that changed since the previous record, carried forward), the
		-- usage fields beyond the four token counts, and the original tool name where
		-- its casing differs.
		CREATE TABLE IF NOT EXISTS message_extras (
			message_id TEXT PRIMARY KEY,
			line INTEGER NOT NULL,
			extras TEXT NOT NULL,
			FOREIGN KEY (message_id) REFERENCES messages(id)
		) WITHOUT ROWID;

		-- One row per source record that is not a message (another record kind, a user
		-- line flagged as meta, a line that is not JSON) and per small file the host
		-- writes beside a session (line -1, one row per file, told apart by ref). The payload is the record itself, with
		-- every string over 2048 characters replaced by its size and SHA-256.
		CREATE TABLE IF NOT EXISTS session_events (
			session_id TEXT NOT NULL,
			line INTEGER NOT NULL,
			kind TEXT NOT NULL,
			ref TEXT NOT NULL DEFAULT '',
			payload TEXT NOT NULL,
			PRIMARY KEY (session_id, line, ref),
			FOREIGN KEY (session_id) REFERENCES sessions(id)
		) WITHOUT ROWID;

		-- ───────────────────────── subagent runs ─────────────────────────
		-- The durable record of child-agent runs, ingested from the artifact
		-- metadata files the host writes beside the parent session
		-- (<project-dir>/subagent-artifacts/<runId>_<agent>_meta.json). A spawn-level
		-- failure produces no assistant messages anywhere, so without this table the
		-- failure is indistinguishable from "nothing happened". The join to the
		-- parent is by directory nesting: the project column is the directory the artifacts
		-- sat beside, the same project name sessions carry. error/model_attempts/
		-- usage are stored verbatim from the artifact; classifying them is an
		-- analyzer's job, not the ingest layer's. Unrecorded fields stay NULL rather
		-- than becoming zero — a run whose artifact recorded no exit code did not
		-- exit zero.
		CREATE TABLE IF NOT EXISTS subagent_runs (
			run_id TEXT PRIMARY KEY,
			project TEXT NOT NULL DEFAULT '',
			agent TEXT,
			task_excerpt TEXT,
			exit_code INTEGER,
			error TEXT,
			model_attempts TEXT, -- JSON array of { model, success, exitCode, error, usage }
			usage TEXT,          -- JSON object { input, output, cacheRead, cacheWrite, cost, turns }
			file_mtime REAL NOT NULL DEFAULT 0,
			ingested_at TEXT NOT NULL
		);

		-- ───────────────────────── proposals (v2) ─────────────────────────

		CREATE TABLE IF NOT EXISTS proposals (
			id TEXT PRIMARY KEY,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			session_id TEXT NOT NULL,
			source_node_id TEXT,
			analyzer_id TEXT,
			target_type TEXT NOT NULL,
			target_path TEXT,
			title TEXT NOT NULL,
			severity TEXT NOT NULL,
			summary TEXT NOT NULL,
			detail TEXT,
			evidence TEXT,
			confidence REAL,
			cost_usd REAL,
			status TEXT NOT NULL DEFAULT 'open',
			input_key TEXT NOT NULL, -- content-addressed: H(source output_key | ordinal)
			-- replay validation (issue #6): the originating high-signal turn ids the
			-- proposal is replayed against, and the grounded result written back from a
			-- 'validation' analysis node. validation_status is one of
			-- unvalidated | supported | unsupported.
			source_message_ids TEXT, -- JSON array of user-message ids; NULL until set
			validated_score REAL, -- [0,1] fraction of replay turns whose friction the rule averts; NULL until validated
			validation_status TEXT NOT NULL DEFAULT 'unvalidated',
			validation_node_id TEXT,
			-- restatement check (issue #265): whether a rule-shaped proposal's rule is
			-- already in the instruction corpus, written back from a 'restatement'
			-- analysis node. rule_status is one of unchecked | gap | partial |
			-- restated | ungrounded; rule_path/rule_quote locate the existing rule.
			rule_status TEXT NOT NULL DEFAULT 'unchecked',
			rule_path TEXT,
			rule_quote TEXT,
			restatement_node_id TEXT,
			FOREIGN KEY (session_id) REFERENCES sessions(id)
		);

		-- ──────────────────── human decisions (append-only) ────────────────────
		-- A decision is EXTERNAL human input (same category as messages), not
		-- derived data: it is not an analysis_node and is not part of a proposal's
		-- identity. It is keyed by the proposal's content-addressed input_key
		-- (NOT the row id) so it re-attaches to the regenerated proposal after a
		-- wipe + recompute — durable memory of how the human responded. Append-only:
		-- never UPDATE/DELETE a row; the latest by decided_at wins. This corpus is
		-- the input source for the future meta-analyzer that proposes improvements
		-- to raise proposal quality.
		CREATE TABLE IF NOT EXISTS proposal_decisions (
			id TEXT PRIMARY KEY,
			proposal_input_key TEXT NOT NULL,
			decision TEXT NOT NULL,        -- accepted | rejected | accepted_modified
			disposition TEXT,              -- planned | done | done_differently (nullable)
			rationale TEXT,               -- free-text human reasoning (nullable)
			actual_change TEXT,           -- commit sha / path / note of what was actually done (nullable)
			harness_ref TEXT,             -- marker of the active prompt/AGENTS.md at decision time (nullable)
			remediation_id TEXT,          -- shared remediations.id when accepted as part of a batch (nullable)
			decided_at TEXT NOT NULL
		);

		-- One remediation action addressing many proposals at once. Same durability
		-- family as proposal_decisions (external human input, never wiped on
		-- recompute): decision rows reference it via remediation_id, so a batch
		-- accept records the shared action once instead of N duplicated rationales.
		CREATE TABLE IF NOT EXISTS remediations (
			id TEXT PRIMARY KEY,
			description TEXT NOT NULL,     -- the remediation action, in the human's words
			actual_change TEXT,            -- commit sha / path / note of what was actually done (nullable)
			created_at TEXT NOT NULL
		);

		-- ──────────────────── human assertions (append-only lifecycle) ────────────────────
		-- A generic, content-addressed record of operator feedback: "surface it, let the
		-- operator say 'not that one', and mute it." This is EXTERNAL human input (same
		-- category as conversation messages and proposal decisions), NOT derived analysis:
		-- it is never an analysis_node and never participates in node identity directly.
		-- Its contribution to identity is via the *config fingerprint*: an analyzer that
		-- consults assertions of a subject kind folds a hash of the active assertion set
		-- into its config fingerprint, so muting marks affected nodes stale/config.
		--
		-- Keyed by CONTENT (subject_kind + subject_key), exactly like decisions are keyed
		-- by the proposal's input_key, so mutes survive a wipe-and-recompute: re-judge the
		-- whole corpus and the mutes still apply because they key on the term, not a row.
		-- The verdict is the kind of judgement; muting is verdict='muted'. Adding the next
		-- kind of operator feedback (accepted/rejected, …) is a new verdict value, not new
		-- schema.
		--
		-- One logical assertion per (subject_kind, subject_key, verdict), content-addressed
		-- so edges to it survive a recompute. Its lifecycle (active until superseded) is
		-- mutable but never deleted: superseded_at is set on unmute, so what was muted
		-- and when stays inspectable.
		CREATE TABLE IF NOT EXISTS assertions (
			id            TEXT PRIMARY KEY, -- content-addressed: H(subject_kind|subject_key|verdict)
			subject_kind  TEXT NOT NULL,    -- 'term' | (later) 'node' | 'proposal' | 'analyzer'
			subject_key   TEXT NOT NULL,    -- content-addressed: the term, an input_key, …
			verdict       TEXT NOT NULL,    -- 'muted' | 'accepted' | 'rejected' | 'accepted_modified' | 'remediation' | …
			reason        TEXT,             -- operator's free-text rationale (nullable); a decision's rationale, a remediation's description
			asserted_at   TEXT NOT NULL,   -- when the judgement was made: a decision's decided_at, a mute's asserted_at
			asserted_by   TEXT,             -- 'operator' | 'agent' (nullable)
			superseded_at TEXT,             -- NULL = active; set on unmute (NULLable)
			-- Decision-qualifier columns (issue #73): the assertions relation also carries
			-- proposal_decisions and remediations, with identical semantics, so existing
			-- tables can be retired in a later change. disposition / actual_change /
			-- harness_ref come from proposal_decisions verbatim; remediation_id groups the
			-- decisions of one shared remediation and references the remediation
			-- assertion's subject_key.
			disposition    TEXT,            -- planned | done | done_differently (nullable)
			actual_change  TEXT,            -- commit sha / path / note of what was actually done (nullable)
			harness_ref    TEXT,            -- marker of the prompt/AGENTS.md at decision time (nullable)
			remediation_id TEXT             -- shared remediation subject_key (nullable)
		);

		-- ──────────────────── analyzer identity & recipe ────────────────────

		CREATE TABLE IF NOT EXISTS analyzer_defs (
			id TEXT PRIMARY KEY,
			label TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			anchor_span TEXT NOT NULL,
			dependencies TEXT NOT NULL DEFAULT '[]',
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS analyzer_versions (
			analyzer_id TEXT NOT NULL,
			version_id TEXT NOT NULL,
			implementation_kind TEXT NOT NULL,
			code_ref TEXT,
			created_at TEXT NOT NULL,
			PRIMARY KEY (analyzer_id, version_id),
			FOREIGN KEY (analyzer_id) REFERENCES analyzer_defs(id)
		);

		CREATE TABLE IF NOT EXISTS prompt_registry (
			hash TEXT PRIMARY KEY,
			content TEXT NOT NULL,
			role TEXT,
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS analyzer_configs (
			id TEXT PRIMARY KEY,
			analyzer_id TEXT NOT NULL,
			config_hash TEXT NOT NULL UNIQUE,
			config_json TEXT NOT NULL,
			label TEXT,
			created_at TEXT NOT NULL,
			FOREIGN KEY (analyzer_id) REFERENCES analyzer_defs(id)
		);

		-- ──────────────────── analysis graph (append-only) ────────────────────

		CREATE TABLE IF NOT EXISTS analysis_runs (
			id TEXT PRIMARY KEY,
			analyzer_id TEXT NOT NULL,
			analyzer_version_id TEXT NOT NULL,
			config_id TEXT NOT NULL,
			session_id TEXT NOT NULL,
			mode TEXT NOT NULL DEFAULT 'fill',
			status TEXT NOT NULL DEFAULT 'ok',
			prompt_bundle_hash TEXT NOT NULL DEFAULT '',
			model_spec TEXT,
			started_at TEXT NOT NULL,
			finished_at TEXT,
			nodes_produced INTEGER NOT NULL DEFAULT 0,
			nodes_skipped INTEGER NOT NULL DEFAULT 0,
			cost_usd REAL NOT NULL DEFAULT 0,
			tokens_used INTEGER NOT NULL DEFAULT 0,
			error_message TEXT
		);

		-- One record per full analyze invocation (a run over many sessions). This is
		-- how a partial overlay stays legible: it records how many sessions were
		-- attempted, completed, and failed, so a run that stalled part-way is
		-- distinguishable from a corpus that genuinely had little to say. Append-only
		-- execution provenance, like analysis_runs; created as 'running' so even an
		-- interrupted run leaves evidence, and finalized with the real counts when
		-- the invocation returns.
		CREATE TABLE IF NOT EXISTS analyze_runs (
			id TEXT PRIMARY KEY,
			mode TEXT NOT NULL DEFAULT 'fill',
			session_attempted INTEGER NOT NULL DEFAULT 0,
			session_completed INTEGER NOT NULL DEFAULT 0,
			session_failed INTEGER NOT NULL DEFAULT 0,
			retried INTEGER NOT NULL DEFAULT 0,
			nodes_produced INTEGER NOT NULL DEFAULT 0,
			nodes_revised INTEGER NOT NULL DEFAULT 0,
			proposals_created INTEGER NOT NULL DEFAULT 0,
			cost_usd REAL NOT NULL DEFAULT 0,
			tokens_used INTEGER NOT NULL DEFAULT 0,
			error_count INTEGER NOT NULL DEFAULT 0,
			error_examples TEXT NOT NULL DEFAULT '[]',
			status TEXT NOT NULL DEFAULT 'running',
			started_at TEXT NOT NULL,
			finished_at TEXT
		);

		-- One row per analyzer whose lineage has been repaired: the revises edges
		-- that link the generations written before lineage followed the subject
		-- (AnalyzerFramework.repairLineage). The repair reads an analyzer's subjects,
		-- so it covers only the analyzers a run registers, and each is recorded on
		-- its own. Append-only provenance of a one-time graph repair, never a cursor
		-- over analysis work. A reader of current nodes refuses an analyzer with
		-- nodes and no row here, because its counts may still hold both generations.
		CREATE TABLE IF NOT EXISTS lineage_repairs (
			analyzer_id TEXT PRIMARY KEY,
			repaired_at TEXT NOT NULL,
			edges INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS analysis_nodes (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			analyzer_id TEXT NOT NULL,
			analyzer_version_id TEXT NOT NULL,
			config_id TEXT NOT NULL,
			run_id TEXT,
			node_kind TEXT NOT NULL,
			content_json TEXT NOT NULL,
			source_set_hash TEXT NOT NULL,
			input_key TEXT NOT NULL,
			output_key TEXT NOT NULL DEFAULT '',
			config_fingerprint TEXT NOT NULL DEFAULT '',
			model_used TEXT,
			cost_usd REAL,
			tokens_used INTEGER,
			-- Token split for this node's LLM inference, when provider-priced: the
			-- input bucket (non-cached), the cached-input bucket (cache read +
			-- cache write), and the output bucket. NULL on deterministic nodes and on
			-- calls that never priced them (cost is never inferred; see Billed cost).
			-- Together with tokens_used they reconcile to totalTokens.
			input_tokens INTEGER,
			cached_input_tokens INTEGER,
			output_tokens INTEGER,
			duration_ms INTEGER,
			created_at TEXT NOT NULL,
			FOREIGN KEY (session_id) REFERENCES sessions(id)
		);

		CREATE TABLE IF NOT EXISTS analysis_edges (
			id TEXT PRIMARY KEY,
			from_node_id TEXT NOT NULL,
			to_ref_kind TEXT NOT NULL,
			to_ref_id TEXT NOT NULL,
			edge_kind TEXT NOT NULL,
			ordinal INTEGER NOT NULL DEFAULT 0,
			FOREIGN KEY (from_node_id) REFERENCES analysis_nodes(id)
		);
	`);

	// Full-text index over messages. External-content, kept in sync by the
	// triggers below; ensureFtsIndex creates it only when it is missing or its
	// definition changed, and rebuilds it from the content table then.
	await ensureFtsIndex(db, "messages_fts", "messages", `
		CREATE VIRTUAL TABLE messages_fts USING fts5(
			content_text,
			content_thinking,
			content='messages',
			content_rowid='rowid'
		)`);
	await db.exec(`

		DROP TRIGGER IF EXISTS messages_ai;
		CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
			INSERT INTO messages_fts(rowid, content_text, content_thinking)
			VALUES (NEW.rowid, NEW.content_text, NEW.content_thinking);
		END;

		DROP TRIGGER IF EXISTS messages_ad;
		CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
			INSERT INTO messages_fts(messages_fts, rowid, content_text, content_thinking)
			VALUES ('delete', OLD.rowid, OLD.content_text, OLD.content_thinking);
		END;
	`);

	// The term index a session's keywords are read from: derived from `messages`
	// like the FTS index above, built here when missing, kept by sync afterwards.
	await ensureTermIndex(db);

	// Proposal full-text index (issue #194): the searchable half of the corpus
	// search surface. External-content over proposals, kept in sync by triggers
	// exactly like messages_fts — gc deletes proposals, so the delete trigger
	// is load-bearing, not decorative.
	await ensureFtsIndex(db, "proposals_fts", "proposals", `
		CREATE VIRTUAL TABLE proposals_fts USING fts5(
			title,
			summary,
			detail,
			evidence,
			content='proposals',
			content_rowid='rowid'
		)`);
	await db.exec(`

		DROP TRIGGER IF EXISTS proposals_ai;
		CREATE TRIGGER proposals_ai AFTER INSERT ON proposals BEGIN
			INSERT INTO proposals_fts(rowid, title, summary, detail, evidence)
			VALUES (NEW.rowid, NEW.title, NEW.summary, NEW.detail, NEW.evidence);
		END;

		DROP TRIGGER IF EXISTS proposals_au;
		CREATE TRIGGER proposals_au AFTER UPDATE OF title, summary, detail, evidence ON proposals BEGIN
			INSERT INTO proposals_fts(proposals_fts, rowid, title, summary, detail, evidence)
			VALUES ('delete', OLD.rowid, OLD.title, OLD.summary, OLD.detail, OLD.evidence);
			INSERT INTO proposals_fts(rowid, title, summary, detail, evidence)
			VALUES (NEW.rowid, NEW.title, NEW.summary, NEW.detail, NEW.evidence);
		END;

		DROP TRIGGER IF EXISTS proposals_ad;
		CREATE TRIGGER proposals_ad AFTER DELETE ON proposals BEGIN
			INSERT INTO proposals_fts(proposals_fts, rowid, title, summary, detail, evidence)
			VALUES ('delete', OLD.rowid, OLD.title, OLD.summary, OLD.detail, OLD.evidence);
		END;
	`);

	// Schema evolution: add missing columns for older databases.
	// Separate from table creation because indexes may reference columns.
	// Also clean up any partial migration artifacts.
	await cleanupPartialMigrations(db);
	await addMissingColumns(db);
	await migrateAnalysisNodesRecipeUniqueness(db);

	// Live-view for retraction: the append-only invariant is enforced by never
	// deleting analysis nodes — retraction hides them from ordinary reads by
	// setting retracted_at, and the live_nodes view is the sanctioned read path
	// for everything that treats a retracted node as absent (scanning, live gaps).
	await db.exec("DROP VIEW IF EXISTS live_nodes");
	await db.exec("CREATE VIEW live_nodes AS SELECT * FROM analysis_nodes WHERE retracted_at IS NULL");
	// Current generation (#260): a live node that no live node revises — the head
	// of its lineage chain. Supersession is the `revises` edge the recomputation
	// wrote, not an inference from analyzer version or created_at. A retracted
	// successor supersedes nothing, so its predecessor is current again.
	//
	// A node an ACTIVE mute silences (#325) is also not current: the operator has
	// said this conclusion does not count, so it must leave every aggregate read
	// (`prospect nodes`, `prospect stats`, the outputs) while staying live and
	// verifiable. Unmuting supersedes the assertion, which makes the mute inert
	// and the node current again.
	await db.exec("DROP VIEW IF EXISTS current_nodes");
	await db.exec(`CREATE VIEW current_nodes AS SELECT * FROM live_nodes n WHERE ${NOT_REVISED_LIVE} AND ${NOT_MUTED_LIVE}`);

	// The wire store: the request and response bodies a source recorded beside its
	// sessions (see src/sync/wire-store.ts). A block is one large piece of a body,
	// kept once by its SHA-256 whichever record holds it. A record is a body's
	// layout, stored as what differs from the earlier record of its chain it
	// extends: the pieces it keeps at the start and the end of that record's layout,
	// and the new pieces between them. No foreign key to sessions: a record may
	// belong to a session another index holds, or to no session at all.
	await db.exec(`
		CREATE TABLE IF NOT EXISTS wire_blocks (
			hash BLOB PRIMARY KEY,
			size INTEGER NOT NULL,
			codec TEXT NOT NULL,
			data BLOB NOT NULL
		);
		CREATE TABLE IF NOT EXISTS wire_records (
			id TEXT PRIMARY KEY,
			session_id TEXT,
			source TEXT NOT NULL,
			kind TEXT NOT NULL,
			chain TEXT NOT NULL,
			timestamp TEXT,
			parent_id TEXT REFERENCES wire_records(id),
			keep_head INTEGER NOT NULL,
			keep_tail INTEGER NOT NULL,
			piece_count INTEGER NOT NULL,
			depth INTEGER NOT NULL,
			codec TEXT NOT NULL,
			layout BLOB NOT NULL,
			size INTEGER NOT NULL,
			sha256 BLOB NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_wire_records_chain ON wire_records(chain, timestamp);
		CREATE INDEX IF NOT EXISTS idx_wire_records_session ON wire_records(session_id);

		-- Sessions of a secondary source stored as a link to their twin, the session of
		-- another source that recorded the same conversation (src/db/twin-queries.ts).
		-- A linked session keeps its wire records and this row, and the row carries the
		-- cursor its file is read from, since the session has no row in sessions.
		CREATE TABLE IF NOT EXISTS session_twins (
			session_id TEXT PRIMARY KEY,
			source TEXT NOT NULL,
			file_path TEXT NOT NULL,
			twin_session_id TEXT NOT NULL,
			twin_index TEXT NOT NULL,
			state TEXT NOT NULL,
			last_line INTEGER NOT NULL DEFAULT 0,
			last_modified REAL NOT NULL DEFAULT 0,
			linked_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_session_twins_file ON session_twins(file_path);

		-- How far each index of primary sessions has been searched for the twins of
		-- copies stored earlier: the last message rowid seen, '' naming this database.
		CREATE TABLE IF NOT EXISTS twin_sweeps (
			corpus TEXT PRIMARY KEY,
			last_rowid INTEGER NOT NULL
		);
	`);

	// Create indexes after schema evolution (they may reference new columns)
	await db.exec(`
		CREATE INDEX IF NOT EXISTS idx_subagent_runs_project ON subagent_runs(project);
		CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
		CREATE INDEX IF NOT EXISTS idx_messages_source ON messages(source);
		CREATE INDEX IF NOT EXISTS idx_messages_role ON messages(role);
		-- One session's messages of one role (#430). Without it, a query on both
		-- columns can run on idx_messages_role and read every message of that role
		-- in the corpus. Building it reads the messages table once, on the first
		-- migrate after an upgrade.
		CREATE INDEX IF NOT EXISTS idx_messages_session_role ON messages(session_id, role);
		CREATE INDEX IF NOT EXISTS idx_background_tasks_session ON background_tasks(session_id);
		CREATE INDEX IF NOT EXISTS idx_sessions_file ON sessions(file_path);
		CREATE INDEX IF NOT EXISTS idx_sessions_source ON sessions(source);

		CREATE INDEX IF NOT EXISTS idx_proposals_session ON proposals(session_id);
		CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status);
		CREATE INDEX IF NOT EXISTS idx_proposals_dedup ON proposals(input_key);

		CREATE INDEX IF NOT EXISTS idx_decisions_input_key ON proposal_decisions(proposal_input_key);
		CREATE INDEX IF NOT EXISTS idx_decisions_remediation ON proposal_decisions(remediation_id);

		CREATE INDEX IF NOT EXISTS idx_assertions_active ON assertions(subject_kind, subject_key);
		CREATE INDEX IF NOT EXISTS idx_assertions_lookup ON assertions(subject_kind, verdict, superseded_at);
		-- Fast lookup of the decisions grouped under one shared remediation (issue #73).
		CREATE INDEX IF NOT EXISTS idx_assertions_remediation ON assertions(subject_kind, remediation_id);

		-- Group nodes into logical units (analyzer + source set) for the
		-- version-alternative timeline, and look up by recipe identity.
		CREATE INDEX IF NOT EXISTS idx_nodes_unit ON analysis_nodes(analyzer_id, source_set_hash);
		CREATE INDEX IF NOT EXISTS idx_nodes_output ON analysis_nodes(output_key);
		CREATE INDEX IF NOT EXISTS idx_nodes_session ON analysis_nodes(session_id);
		CREATE INDEX IF NOT EXISTS idx_nodes_analyzer ON analysis_nodes(analyzer_id);
		-- One session's nodes of one analyzer. Without it, a query on both columns
		-- can run on idx_nodes_analyzer and read every node that analyzer ever
		-- wrote, across the corpus, to find one session's. The lineage heads run
		-- once per analyzer per session. Building it reads analysis_nodes once, on
		-- the first migrate after an upgrade.
		CREATE INDEX IF NOT EXISTS idx_nodes_session_analyzer ON analysis_nodes(session_id, analyzer_id);

		CREATE INDEX IF NOT EXISTS idx_edges_from ON analysis_edges(from_node_id);
		CREATE INDEX IF NOT EXISTS idx_edges_to ON analysis_edges(to_ref_id, edge_kind);
		CREATE INDEX IF NOT EXISTS idx_edges_kind ON analysis_edges(edge_kind);
	`);

	// Recipe identity is unique among the *live* nodes, and only among them.
	//
	// A node's identity is its recipe, so two live nodes with the same recipe
	// never both exist. A *retracted* node is not live: it is a tombstone
	// standing where a node used to be, and DESIGN.md says a retracted node is
	// absent from scanning, so its unit classifies `missing` and is recomputed.
	// A recomputation writes the same recipe again, so the uniqueness has to
	// exempt the retracted rows — otherwise the recomputation collides with the
	// tombstone of the very node it replaces, the insert is swallowed as a
	// duplicate, and the unit stays missing forever.
	//
	// The index is partial (`WHERE retracted_at IS NULL`) rather than a table
	// constraint, because SQLite cannot express a partial UNIQUE constraint on a
	// column.
	await db.exec(`
		DROP INDEX IF EXISTS idx_nodes_input_key_unique;
		CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_input_key_live ON analysis_nodes(input_key) WHERE retracted_at IS NULL;
	`);

	// The rewriting evaluation bench (src/bench/): recipes addressed by the hash of
	// everything that changes an answer, wires stored in the graph above, and the
	// derived measures kept beside them. Rows are immutable; corrections add rows.
	await db.exec(`
		CREATE TABLE IF NOT EXISTS bench_variant (
			variant_id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			source_sha256 TEXT NOT NULL,
			tool_commit TEXT,
			axes_json TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS bench_prompt (
			sha256 TEXT PRIMARY KEY,
			role TEXT NOT NULL,
			text TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS bench_model (
			model_id TEXT PRIMARY KEY,
			provider TEXT NOT NULL,
			model_name TEXT NOT NULL,
			settings_json TEXT NOT NULL,
			settings_hash TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS bench_price (
			model_id TEXT NOT NULL,
			effective_from TEXT NOT NULL,
			input_usd_per_mtok REAL NOT NULL,
			cached_input_usd_per_mtok REAL NOT NULL,
			cache_write_usd_per_mtok REAL NOT NULL,
			output_usd_per_mtok REAL NOT NULL,
			source TEXT,
			PRIMARY KEY (model_id, effective_from)
		);
		CREATE TABLE IF NOT EXISTS bench_experiment (
			experiment_id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			variant_id TEXT NOT NULL,
			prompt_sha256 TEXT NOT NULL,
			model_id TEXT NOT NULL,
			input_text_sha256 TEXT NOT NULL,
			input_render_sha256 TEXT NOT NULL,
			draw INTEGER NOT NULL,
			bench_commit TEXT NOT NULL,
			created_at TEXT NOT NULL,
			status TEXT NOT NULL,
			answer_sha256 TEXT,
			stop_reason TEXT
		);
		CREATE TABLE IF NOT EXISTS bench_attempt (
			experiment_id TEXT NOT NULL,
			attempt INTEGER NOT NULL,
			request_call_id TEXT,
			response_call_id TEXT,
			status TEXT NOT NULL,
			http_status INTEGER,
			error_class TEXT,
			seconds REAL NOT NULL,
			started_at TEXT NOT NULL,
			run_id TEXT,
			PRIMARY KEY (experiment_id, attempt)
		);
		CREATE TABLE IF NOT EXISTS bench_usage (
			experiment_id TEXT NOT NULL,
			attempt INTEGER NOT NULL,
			input_tokens INTEGER NOT NULL,
			cache_read_tokens INTEGER NOT NULL,
			cache_write_tokens INTEGER NOT NULL,
			output_tokens INTEGER NOT NULL,
			reasoning_tokens INTEGER NOT NULL,
			cost_usd_reported REAL,
			static_prefix_bytes INTEGER,
			request_bytes INTEGER,
			PRIMARY KEY (experiment_id, attempt)
		);
		CREATE TABLE IF NOT EXISTS bench_run (
			run_id TEXT PRIMARY KEY,
			label TEXT NOT NULL,
			sample_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			notes TEXT,
			status TEXT NOT NULL DEFAULT 'running'
		);
		CREATE TABLE IF NOT EXISTS bench_run_variant (
			run_id TEXT NOT NULL,
			variant_id TEXT NOT NULL,
			PRIMARY KEY (run_id, variant_id)
		);
		CREATE TABLE IF NOT EXISTS bench_sample (
			sample_id TEXT PRIMARY KEY,
			seed TEXT NOT NULL,
			rule_json TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS bench_sample_text (
			sample_id TEXT NOT NULL,
			text_sha256 TEXT NOT NULL,
			order_no INTEGER NOT NULL,
			kind TEXT NOT NULL,
			chars INTEGER NOT NULL,
			format TEXT NOT NULL,
			half TEXT NOT NULL,
			PRIMARY KEY (sample_id, text_sha256)
		);
		CREATE TABLE IF NOT EXISTS bench_text_result (
			run_id TEXT NOT NULL,
			variant_id TEXT NOT NULL,
			text_sha256 TEXT NOT NULL,
			experiment_id TEXT NOT NULL,
			pref_experiment_id TEXT,
			rewrite_sha256 TEXT NOT NULL,
			words_in INTEGER NOT NULL,
			words_out INTEGER NOT NULL,
			vale_json TEXT NOT NULL,
			vale_pass INTEGER NOT NULL,
			pref_json TEXT NOT NULL,
			pref_pass INTEGER NOT NULL,
			derive_version TEXT NOT NULL,
			PRIMARY KEY (run_id, variant_id, text_sha256)
		);
		CREATE TABLE IF NOT EXISTS bench_pair (
			pair_id TEXT PRIMARY KEY,
			original_text_sha256 TEXT NOT NULL,
			rewrite_sha256 TEXT NOT NULL,
			judge_prompt_sha256 TEXT NOT NULL,
			panel_version TEXT NOT NULL,
			writer_experiment_id TEXT
		);
		CREATE TABLE IF NOT EXISTS bench_vote (
			vote_id TEXT PRIMARY KEY,
			pair_id TEXT NOT NULL,
			judge_model_id TEXT NOT NULL,
			ord INTEGER NOT NULL,
			reading INTEGER NOT NULL,
			experiment_id TEXT NOT NULL,
			winner TEXT,
			reason TEXT,
			seconds REAL NOT NULL,
			cost_usd REAL
		);
		CREATE TABLE IF NOT EXISTS bench_elo_fit (
			fit_id TEXT PRIMARY KEY,
			votes_sha256 TEXT NOT NULL,
			method_version TEXT NOT NULL,
			params_json TEXT NOT NULL,
			ratings_json TEXT NOT NULL,
			interval_json TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS bench_event (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			kind TEXT NOT NULL,
			experiment_id TEXT,
			run_id TEXT,
			detail_json TEXT,
			at TEXT NOT NULL
		);
	`);

	await addMissingBenchColumns(db);

	// Fold existing proposal_decisions and remediations onto the assertions
	// relation (issue #73). Idempotent: for an already-migrated DB it is a no-op,
	// and it can be run again after a partial failure. The old tables are kept
	// intact (they remain the reversible rollback) until a separate change drops
	// them.
	await migrateDecisionsToAssertions(db);

	await lowerOldLineCursors(db);
	await recordParentLinks(db);
	// After recordParentLinks, which creates the triggers that queue a session whose
	// link moved: a repair that resolves a codex child's link queues the child and the
	// parent it now names through them, including on the first migration of a database
	// written before the triggers existed.
	await repairCodexParents(db);
	// The twin keys a secondary source's sessions are matched by, built from the messages
	// when missing and kept by sync afterwards. Last, because it reads columns that
	// addMissingColumns adds to an older messages table.
	await ensureTwinKeys(db);
}

/**
 * Record the parent link of every session indexed before sync recorded it (#416).
 *
 * A pi child run's header names no parent; pi records it in the run's path, which
 * the pi sources read through {@link parentSessionFromRunPath}. Rows indexed before
 * the always-on `pi` source read the path have a NULL parent, and sync never
 * re-reads a file whose mtime has not changed, so the link is written here. Only an
 * empty parent is filled, and only with a session that is indexed: a run whose
 * parent has no row keeps NULL, and a later migration links it once the parent is.
 *
 * Every linked row also gets its `parent_kind`, by the rule sync uses
 * ({@link parentKindOf}). A row that has one keeps it.
 *
 * A link is an input of the analyzers that read it, so a session whose link this
 * writes, and the parent it names, go back on the plain-fill queue. So does a pi
 * child run that was linked before the kind existed: it was read as a fork.
 * Afterwards the triggers {@link PARENT_LINK_TRIGGERS} queue the sessions of every
 * link that sync or a later migration writes.
 *
 * Runs on every migration. A database with nothing to record reads the candidate
 * rows and writes nothing.
 */
export async function recordParentLinks(db: AsyncDatabase): Promise<void> {
	const candidates = (await db
		.prepare(
			`SELECT id, source, file_path, parent_session FROM sessions
			  WHERE (TRIM(COALESCE(parent_session, '')) <> '' AND parent_kind IS NULL)
			     OR (TRIM(COALESCE(parent_session, '')) = '' AND file_path LIKE '%run-%session.jsonl')`,
		)
		.all()) as Array<{ id: string; source: string; file_path: string; parent_session: string | null }>;
	const writes = candidates.flatMap((row) => {
		const kind = parentKindOf(row.source, row.file_path);
		if (row.parent_session?.trim()) return [{ id: row.id, source: row.source, parent: row.parent_session, kind, linkOnlyIfIndexed: false }];
		const parent = isChildRunSessionPath(row.file_path) ? parentSessionFromRunPath(row.file_path) : null;
		return parent && parent !== row.id ? [{ id: row.id, source: row.source, parent, kind, linkOnlyIfIndexed: true }] : [];
	});
	if (writes.length === 0) {
		await db.exec(PARENT_LINK_TRIGGERS);
		return;
	}
	const setKind = db.prepare("UPDATE sessions SET parent_kind = ? WHERE id = ? AND parent_kind IS NULL");
	const requeue = db.prepare("UPDATE sessions SET analyzed_message_count = NULL WHERE id IN (?, ?)");
	const link = db.prepare(
		"UPDATE sessions SET parent_session = ?, parent_kind = ? WHERE id = ? AND TRIM(COALESCE(parent_session, '')) = '' AND EXISTS (SELECT 1 FROM sessions WHERE id = ?)",
	);
	await db.transaction(async () => {
		for (const w of writes) {
			const changed = w.linkOnlyIfIndexed ? await link.run(w.parent, w.kind, w.id, w.parent) : await setKind.run(w.kind, w.id);
			const readAsFork = !w.linkOnlyIfIndexed && w.kind === "child" && w.source === "pi";
			if (changed.changes > 0 && (w.linkOnlyIfIndexed || readAsFork)) await requeue.run(w.id, w.parent);
		}
	})();
	await db.exec(PARENT_LINK_TRIGGERS);
}

/**
 * Put a session back on the plain-fill queue when its parent link changes, and the
 * parents on both ends of the change with it: the link is an input of the units of
 * the session (message-origin, turn-frustration) and of its parent's work moved to
 * children (delegation-outcomes). A plain fill only scans sessions on the queue, so
 * without this a link recorded after the analysis would leave the old units in
 * place until the session grew.
 *
 * Created after {@link recordParentLinks} fills the kinds of rows indexed before
 * the column existed, so that fill queues only the sessions whose reading moved.
 */
const PARENT_LINK_TRIGGERS = `
	CREATE TRIGGER IF NOT EXISTS sessions_parent_link_ai AFTER INSERT ON sessions
	WHEN TRIM(COALESCE(NEW.parent_session, '')) <> '' BEGIN
		UPDATE sessions SET analyzed_message_count = NULL WHERE id = NEW.parent_session;
	END;
	CREATE TRIGGER IF NOT EXISTS sessions_parent_link_au AFTER UPDATE OF parent_session, parent_kind ON sessions
	WHEN OLD.parent_session IS NOT NEW.parent_session OR OLD.parent_kind IS NOT NEW.parent_kind BEGIN
		UPDATE sessions SET analyzed_message_count = NULL WHERE id IN (NEW.id, OLD.parent_session, NEW.parent_session);
	END;
`;

/**
 * Lower, once, the line cursor of every session whose adapter counted the empty
 * element after a file's final newline as a line read.
 *
 * Pi, Pi subagent and Claude Code sessions indexed before that was fixed keep a
 * cursor one too high, so the first line appended after the upgrade would still be
 * skipped. Reading one line again is harmless: messages insert with INSERT OR
 * IGNORE on their id. The database's `user_version` records that this ran, so a
 * later `migrate()` leaves the cursors alone. A line lost before the upgrade is not
 * recovered by this: only a read from line 0 finds it.
 */
/** Read `PRAGMA user_version`. better-sqlite3 answers with an array of rows: [{ user_version: n }]. */
async function readUserVersion(db: AsyncDatabase): Promise<number> {
	const rows = (await db.pragma("user_version")) as unknown;
	const first = Array.isArray(rows) ? (rows[0] as { user_version?: unknown } | undefined) : undefined;
	// Any other shape stops the migration: guessing "0" would lower every cursor again on each start.
	if (typeof first?.user_version !== "number") throw new Error(`unexpected PRAGMA user_version result: ${JSON.stringify(rows)}`);
	return first.user_version;
}

export async function lowerOldLineCursors(db: AsyncDatabase, hooks: { afterUpdate?: () => Promise<void> } = {}): Promise<void> {
	if ((await readUserVersion(db)) >= 1) return;
	// The cursor change and the version that records it are one transaction: a crash
	// between them rolls both back, and a second process that opened the database at the
	// same moment reads the version again under the transaction, so the cursors are
	// lowered once in total. SQLite keeps `user_version` in the database header, and it
	// is written inside a transaction like any other change.
	await db.transaction(async () => {
		if ((await readUserVersion(db)) >= 1) return;
		await db.exec("UPDATE sessions SET last_line = last_line - 1 WHERE source IN ('pi', 'pi-subagent', 'claude') AND last_line > 0");
		if (hooks.afterUpdate) await hooks.afterUpdate();
		await db.exec("PRAGMA user_version = 1");
	})();
}

/**
 * Clean up partial migration artifacts that may exist from interrupted migrations.
 */
async function cleanupPartialMigrations(db: AsyncDatabase): Promise<void> {
	// Drop proposals_old if it exists (leftover from failed v1→v2 migration)
	await db.exec("DROP TABLE IF EXISTS proposals_old");

	// Drop the old indexes that referenced old column names
	await db.exec("DROP INDEX IF EXISTS idx_nodes_input_hash");
	await db.exec("DROP INDEX IF EXISTS idx_nodes_config");
}

/**
 * Add missing columns to existing tables. This handles schema evolution for
 * databases created before these columns were added. We check if the column
 * exists before adding it, since SQLite doesn't support IF NOT EXISTS on ALTER.
 */
async function addMissingColumns(db: AsyncDatabase): Promise<void> {
	const hasColumn = async (table: string, column: string): Promise<boolean> => {
		const rows = (await db
			.prepare(`PRAGMA table_info(${table})`)
			.all()) as Array<{ name: string; type: string }>;
		return rows.some((r) => r.name === column);
	};

	// sessions: source column if missing
	if (!await hasColumn("sessions", "source")) {
		await db.exec("ALTER TABLE sessions ADD COLUMN source TEXT DEFAULT 'pi'");
		await db.exec("UPDATE sessions SET source = 'pi' WHERE source IS NULL");
	}

	// sessions: human-readable name (issue #207), captured at sync time. Nullable;
	// existing rows are backfilled only by a full re-sync from transcripts.
	if (!await hasColumn("sessions", "name")) {
		await db.exec("ALTER TABLE sessions ADD COLUMN name TEXT");
	}

	// sessions: the message count a clean analysis covered. Without it a plain
	// fill cannot tell a finished session from one that kept running after it was
	// analysed, and the units those later messages add would never be computed.
	// NULL on rows analysed before the column existed: they read as grown, so the
	// next plain fill scans each once and the queue settles.
	if (!(await hasColumn("sessions", "analyzed_message_count"))) {
		await db.exec("ALTER TABLE sessions ADD COLUMN analyzed_message_count INTEGER");
	}

	// sessions: tool_inventory (active tool set capture; NULL = UNKNOWN)
	if (!(await hasColumn("sessions", "tool_inventory"))) {
		await db.exec("ALTER TABLE sessions ADD COLUMN tool_inventory TEXT");
	}

	// sessions: the machine that wrote the session, so a mirrored tree from another
	// computer stays distinguishable from the local one. Existing rows keep '' — they
	// are not re-read, because a full re-import costs a model run per session and the
	// attribution of an old session is worth little against that.
	if (!(await hasColumn("sessions", "host"))) {
		await db.exec("ALTER TABLE sessions ADD COLUMN host TEXT NOT NULL DEFAULT ''");
		// A database that predates the column holds only this machine's sessions, because that is
		// the only place sync read them. Naming the local host costs one UPDATE, where a re-import
		// would cost a model run per session to attribute rows that are already here.
		await db.prepare("UPDATE sessions SET host = ? WHERE host = ''").run(os.hostname());
	}

	// sessions: what a parent link records (#416). `recordParentLinks`, at the end of
	// the migration, fills it on every linked row, so no re-read is needed.
	if (!(await hasColumn("sessions", "parent_kind"))) {
		await db.exec("ALTER TABLE sessions ADD COLUMN parent_kind TEXT CHECK (parent_kind IN ('fork', 'child'))");
	}

	// messages: add source column if missing
	if (!await hasColumn("messages", "source")) {
		await db.exec("ALTER TABLE messages ADD COLUMN source TEXT DEFAULT 'pi'");
		await db.exec("UPDATE messages SET source = 'pi' WHERE source IS NULL");
	}

	// messages: model and billed cost (issue #65). Both are nullable — a message
	// whose transcript recorded no model/cost keeps NULL rather than a guessed
	// value (cost is money; a silent 0 reads as "this was free"). Existing rows
	// are filled only by a full re-sync that rebuilds the index from transcripts;
	// incremental sync fills them for newly appended messages.
	if (!await hasColumn("messages", "model")) {
		await db.exec("ALTER TABLE messages ADD COLUMN model TEXT");
	}
	if (!await hasColumn("messages", "cost_usd")) {
		await db.exec("ALTER TABLE messages ADD COLUMN cost_usd REAL");
	}

	// messages: token usage (JSON). Added after model/cost; databases created
	// before usage was recorded lack this column and fail on INSERT.
	if (!await hasColumn("messages", "usage")) {
		await db.exec("ALTER TABLE messages ADD COLUMN usage TEXT");
	}

	// messages: the provider's own message id, so several rows can be recognised
	// as one billed API call. Claude Code writes each content block of a single
	// assistant response as its own JSONL line, every one repeating that
	// response's `usage` — 125k rows for 59k real calls on this corpus, so
	// summing rows overstates Claude tokens by 111%. Pi writes one row per
	// response and needs no de-duplication; its id is stored here too so the
	// column means the same thing for both sources. NULL on rows indexed before
	// this column existed — a full re-sync backfills them.
	if (!await hasColumn("messages", "provider_message_id")) {
		await db.exec("ALTER TABLE messages ADD COLUMN provider_message_id TEXT");
	}

	// messages: the host's stop reason and error text for an assistant generation.
	// Until these existed the index could see a tool that ran and failed, but not
	// a *turn* that failed — the model never produced a usable response at all.
	// That is the larger class on a real corpus, and it is invisible without
	// these two columns. NULL on rows indexed before they existed; a full re-sync
	// backfills them, and the failure-modes analyzer states that coverage rather
	// than reading an absent column as "nothing went wrong".
	if (!await hasColumn("messages", "stop_reason")) {
		await db.exec("ALTER TABLE messages ADD COLUMN stop_reason TEXT");
	}
	if (!await hasColumn("messages", "error_message")) {
		await db.exec("ALTER TABLE messages ADD COLUMN error_message TEXT");
	}

	// proposals v2: check if it has v1 schema (has "target" instead of "title")
	// and migrate to v2
	if (!await hasColumn("proposals", "title") && await hasColumn("proposals", "target")) {
		await migrateProposalsToV2(db);
	}

	// proposals: restatement-check write-back (issue #265). Existing rows start
	// 'unchecked' — the truth about a proposal nothing has compared yet.
	if (!await hasColumn("proposals", "rule_status")) {
		await db.exec("ALTER TABLE proposals ADD COLUMN rule_status TEXT NOT NULL DEFAULT 'unchecked'");
	}
	for (const col of ["rule_path", "rule_quote", "restatement_node_id"] as const) {
		if (!await hasColumn("proposals", col)) {
			await db.exec(`ALTER TABLE proposals ADD COLUMN ${col} TEXT`);
		}
	}

	// analysis_nodes: rename input_hash to input_key, add output_key and config_fingerprint
	if (!await hasColumn("analysis_nodes", "input_key")) {
		if (await hasColumn("analysis_nodes", "input_hash")) {
			await db.exec("ALTER TABLE analysis_nodes RENAME COLUMN input_hash TO input_key");
		}
	}
	if (!await hasColumn("analysis_nodes", "output_key")) {
		await db.exec("ALTER TABLE analysis_nodes ADD COLUMN output_key TEXT DEFAULT ''");
		await db.exec("UPDATE analysis_nodes SET output_key = '' WHERE output_key IS NULL");
	}
	if (!await hasColumn("analysis_nodes", "config_fingerprint")) {
		await db.exec("ALTER TABLE analysis_nodes ADD COLUMN config_fingerprint TEXT DEFAULT ''");
		await db.exec("UPDATE analysis_nodes SET config_fingerprint = '' WHERE config_fingerprint IS NULL");
	}

	// analysis_nodes: token split for the node's LLM inference. Databases created
	// before these existed keep NULL, never a guessed 0 -- the graph is disposable
	// and rebuilt from transcripts, so an old DB's NULLs are honest about being
	// unrecorded rather than claiming "no inference cost".
	for (const col of ["input_tokens", "cached_input_tokens", "output_tokens"] as const) {
		if (!await hasColumn("analysis_nodes", col)) {
			await db.exec(`ALTER TABLE analysis_nodes ADD COLUMN ${col} INTEGER`);
		}
	}

	// analyze_runs: whole-run overlay. `retried` counts throttled LLM calls that
	// the retry layer absorbed after a 429/5xx, so the next person can tell "we
	// were throttled and recovered" (high retried, low failed) from "we were
	// throttled and gave up" (high retried, high failed) — a coverage number with
	// no visibility into why produced the wrong diagnosis in the first place.
	if (!await hasColumn("analyze_runs", "retried")) {
		await db.exec("ALTER TABLE analyze_runs ADD COLUMN retried INTEGER NOT NULL DEFAULT 0");
	}

	// analysis_runs: add missing columns
	if (!await hasColumn("analysis_runs", "mode")) {
		await db.exec("ALTER TABLE analysis_runs ADD COLUMN mode TEXT DEFAULT 'fill'");
		await db.exec("UPDATE analysis_runs SET mode = 'fill' WHERE mode IS NULL");
	}
	if (!await hasColumn("analysis_runs", "nodes_produced")) {
		await db.exec("ALTER TABLE analysis_runs ADD COLUMN nodes_produced INTEGER DEFAULT 0");
		await db.exec("UPDATE analysis_runs SET nodes_produced = 0 WHERE nodes_produced IS NULL");
	}
	if (!await hasColumn("analysis_runs", "nodes_skipped")) {
		await db.exec("ALTER TABLE analysis_runs ADD COLUMN nodes_skipped INTEGER DEFAULT 0");
		await db.exec("UPDATE analysis_runs SET nodes_skipped = 0 WHERE nodes_skipped IS NULL");
	}

	// proposal_decisions: link decisions to a shared remediation (databases
	// created before the remediations table existed)
	if (!await hasColumn("proposal_decisions", "remediation_id")) {
		await db.exec("ALTER TABLE proposal_decisions ADD COLUMN remediation_id TEXT");
	}

	// analysis_edges: add missing id and ordinal columns
	if (!await hasColumn("analysis_edges", "id")) {
		await db.exec("ALTER TABLE analysis_edges ADD COLUMN id TEXT");
	}
	if (!await hasColumn("analysis_edges", "ordinal")) {
		await db.exec("ALTER TABLE analysis_edges ADD COLUMN ordinal INTEGER DEFAULT 0");
		await db.exec("UPDATE analysis_edges SET ordinal = 0 WHERE ordinal IS NULL");
	}

	// Retraction tombstones: NULL = live. Never physically delete an analysis node;
	// set retracted_at (and the gc provenance) instead so the graph stays append-only
	// and as-of reads can still see the node before its retraction.
	if (!await hasColumn("analysis_nodes", "retracted_at")) {
		await db.exec("ALTER TABLE analysis_nodes ADD COLUMN retracted_at TEXT");
	}
	if (!await hasColumn("analysis_nodes", "retracted_by_run")) {
		await db.exec("ALTER TABLE analysis_nodes ADD COLUMN retracted_by_run TEXT");
	}

	// proposals: billed dollar cost of the source work (issue #71). Nullable — a
	// proposal with no priced source turns keeps NULL, never a synthetic 0.
	// Existing proposals get NULL too (unbackfilled by design); a fresh analyse
	// run repopulates them, since the proposals table is rebuilt from nodes.
	if (!await hasColumn("proposals", "cost_usd")) {
		await db.exec("ALTER TABLE proposals ADD COLUMN cost_usd REAL");
	}

	// assertions: decision-qualifier columns (issue #73). Databases created before
	// decisions/remediations were folded onto the assertions relation lack these;
	// migrate() adds them in place so the migration is reversible. (Verified
	// column names come from the fixed assertions CREATE TABLE above.)
	for (const col of ["disposition", "actual_change", "harness_ref", "remediation_id"] as const) {
		if (!await hasColumn("assertions", col)) {
			await db.exec(`ALTER TABLE assertions ADD COLUMN ${col} TEXT`);
		}
	}

	// prompt_registry: legacy (pre-0.2.0) databases declare full_hash TEXT NOT
	// NULL, which breaks registerPrompt — v0.2.0 no longer supplies the column,
	// so the first prompt registration fails with "NOT NULL constraint failed:
	// prompt_registry.full_hash". Nothing reads full_hash (hash is derived in
	// code from the content), so rather than carry the dead column forward we
	// drop it where it exists. SQLite ≥ 3.35 supports DROP COLUMN for a plain
	// column like this one.
	if (await hasColumn("prompt_registry", "full_hash")) {
		await db.exec("ALTER TABLE prompt_registry DROP COLUMN full_hash");
	}

}

/**
 * Bench columns added after the bench tables first shipped: the run a paid
 * attempt belongs to, so the budget ceiling can sum what a run has spent, and
 * the status of each run (running, complete or stopped_at_budget). Runs after
 * the bench tables exist, because addMissingColumns runs before them.
 */
async function addMissingBenchColumns(db: AsyncDatabase): Promise<void> {
	const hasColumn = async (table: string, column: string): Promise<boolean> => {
		const rows = (await db.prepare(`PRAGMA table_info(${table})`).all()) as Array<{ name: string; type: string }>;
		return rows.some((r) => r.name === column);
	};
	if (!await hasColumn("bench_attempt", "run_id")) {
		await db.exec("ALTER TABLE bench_attempt ADD COLUMN run_id TEXT");
	}
	if (!await hasColumn("bench_run", "status")) {
		await db.exec("ALTER TABLE bench_run ADD COLUMN status TEXT NOT NULL DEFAULT 'running'");
	}
}

/**
 * Migrate `analysis_nodes` so recipe identity is unique among the *live* rows
 * only.
 *
 * The table declared `input_key TEXT NOT NULL UNIQUE`, which made the
 * uniqueness unconditional: a retracted node kept its recipe reserved, so the
 * recomputation that DESIGN.md describes ("a retracted node is absent from
 * scanning, so its unit classifies `missing` and is recomputed") collided with
 * the tombstone of the very node it replaces. The insert lost the unique
 * violation, the framework read it as a peer that had already done the same
 * work, and the unit stayed missing forever.
 *
 * SQLite cannot express a partial UNIQUE constraint on a column, so the
 * constraint becomes a partial unique index over the live rows. The table has
 * to be rebuilt to drop the old constraint, so this runs once per database: the
 * rows are copied, the old table is dropped, and the new one takes its place.
 */
async function migrateAnalysisNodesRecipeUniqueness(db: AsyncDatabase): Promise<void> {
	const rows = (await db
		.prepare("PRAGMA index_list(analysis_nodes)")
		.all()) as Array<{ name: string; unique: number; origin: string }>;
	// The table-level UNIQUE shows up as an auto-index ("sqlite_autoindex_…")
	// with origin "u". A partial index shows up with origin "c".
	const hasTableUnique = rows.some((r) => r.origin === "u");
	if (!hasTableUnique) return;

	// The table is rebuilt rather than renamed: SQLite rewrites a `REFERENCES`
	// clause to name the renamed table, so renaming `analysis_nodes` would
	// leave `analysis_edges` pointing at a table that is then dropped, and the
	// next edge insert would fail. Copying into a new table and renaming that
	// one leaves the edge table's foreign key naming `analysis_nodes`, which is
	// the name the rebuilt table ends up with.
	//
	// The views are dropped first and recreated by the caller: they name
	// `analysis_nodes`, and SQLite refuses to rename a table a view reads.
	await db.exec("DROP VIEW IF EXISTS live_nodes");
	await db.exec("DROP VIEW IF EXISTS current_nodes");
	// Foreign keys are already off for the whole migration (see `migrate`), which is
	// what lets the rebuilt table be dropped while `analysis_edges` may still name
	// node ids the old one held.
	await db.exec(`
		CREATE TABLE analysis_nodes_new (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			analyzer_id TEXT NOT NULL,
			analyzer_version_id TEXT NOT NULL,
			config_id TEXT NOT NULL,
			run_id TEXT,
			node_kind TEXT NOT NULL,
			content_json TEXT NOT NULL,
			source_set_hash TEXT NOT NULL,
			input_key TEXT NOT NULL,
			output_key TEXT NOT NULL DEFAULT '',
			config_fingerprint TEXT NOT NULL DEFAULT '',
			model_used TEXT,
			cost_usd REAL,
			tokens_used INTEGER,
			input_tokens INTEGER,
			cached_input_tokens INTEGER,
			output_tokens INTEGER,
			duration_ms INTEGER,
			created_at TEXT NOT NULL,
			retracted_at TEXT,
			retracted_by_run TEXT,
			FOREIGN KEY (session_id) REFERENCES sessions(id)
		)`);
	await db.exec(`INSERT INTO analysis_nodes_new (
		id, session_id, analyzer_id, analyzer_version_id, config_id, run_id, node_kind,
		content_json, source_set_hash, input_key, output_key, config_fingerprint,
		model_used, cost_usd, tokens_used, input_tokens, cached_input_tokens,
		output_tokens, duration_ms, created_at, retracted_at, retracted_by_run
	) SELECT
		id, session_id, analyzer_id, analyzer_version_id, config_id, run_id, node_kind,
		content_json, source_set_hash, input_key, output_key, config_fingerprint,
		model_used, cost_usd, tokens_used, input_tokens, cached_input_tokens,
		output_tokens, duration_ms, created_at, retracted_at, retracted_by_run
		FROM analysis_nodes`);
	await db.exec("DROP TABLE analysis_nodes");
	await db.exec("ALTER TABLE analysis_nodes_new RENAME TO analysis_nodes");
}

/**
 * Migrate proposals table from v1 to v2 by recreating with correct schema.
 * V1 had: id, created_at, session_id, target, severity, summary, detail, evidence, status, dedup_hash, source_node_id
 * V2 has: id, created_at, updated_at, session_id, source_node_id, analyzer_id, target_type, target_path, title, severity, summary, detail, evidence, confidence, status, input_key, source_message_ids, validated_score, validation_status, validation_node_id
 */
async function migrateProposalsToV2(db: AsyncDatabase): Promise<void> {
	// Rename existing proposals to proposals_old (backup)
	await db.exec("ALTER TABLE proposals RENAME TO proposals_old");
	// Create new table with correct schema
	await db.exec(`CREATE TABLE proposals (
		id TEXT PRIMARY KEY,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		session_id TEXT NOT NULL,
		source_node_id TEXT,
		analyzer_id TEXT,
		target_type TEXT NOT NULL,
		target_path TEXT,
		title TEXT NOT NULL,
		severity TEXT NOT NULL,
		summary TEXT NOT NULL,
		detail TEXT,
		evidence TEXT,
		confidence REAL,
		cost_usd REAL,
		status TEXT NOT NULL DEFAULT 'open',
		input_key TEXT NOT NULL,
		source_message_ids TEXT,
		validated_score REAL,
		validation_status TEXT NOT NULL DEFAULT 'unvalidated',
		validation_node_id TEXT,
		rule_status TEXT NOT NULL DEFAULT 'unchecked',
		rule_path TEXT,
		rule_quote TEXT,
		restatement_node_id TEXT,
		FOREIGN KEY (session_id) REFERENCES sessions(id)
	)`);
	// Copy data with column mapping
	await db.exec(`INSERT INTO proposals SELECT
		id, created_at, created_at AS updated_at, session_id, source_node_id, NULL AS analyzer_id,
		target AS target_type, NULL AS target_path, summary AS title, severity, summary, detail, evidence, confidence,
		status, dedup_hash AS input_key, NULL AS source_message_ids, NULL AS validated_score,
		'unvalidated' AS validation_status, NULL AS validation_node_id,
		'unchecked' AS rule_status, NULL AS rule_path, NULL AS rule_quote, NULL AS restatement_node_id
		FROM proposals_old`);
	await db.exec("DROP TABLE proposals_old");
}

/**
 * Create an external-content FTS5 index if it is missing or its definition
 * changed, and keep it complete.
 *
 * `migrate()` runs every time a command opens the database. Dropping and
 * recreating the index there emptied it on every command while its content
 * table kept its rows: search then missed everything older than the current
 * command, and deleting a row the index never saw (gc deleting a proposal)
 * failed with "database disk image is malformed". So the index is recreated
 * only when its stored definition differs from `createSql`, and rebuilt from
 * the content table whenever it was just created or its row count differs
 * from the content table's — which also repairs a database an earlier version
 * left empty.
 */
async function ensureFtsIndex(db: AsyncDatabase, name: string, contentTable: string, createSql: string): Promise<void> {
	const normalise = (sql: string) => sql.replace(/\s+/g, " ").trim();
	const existing = (await db
		.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(name)) as { sql: string } | undefined;
	if (!existing || normalise(existing.sql) !== normalise(createSql)) {
		await db.exec(`DROP TABLE IF EXISTS ${name}; ${createSql};`);
		await db.exec(`INSERT INTO ${name}(${name}) VALUES('rebuild')`);
		return;
	}
	const indexed = (await db.prepare(`SELECT COUNT(*) AS n FROM ${name}_docsize`).get()) as { n: number };
	const content = (await db.prepare(`SELECT COUNT(*) AS n FROM ${contentTable}`).get()) as { n: number };
	if (indexed.n !== content.n) await db.exec(`INSERT INTO ${name}(${name}) VALUES('rebuild')`);
}
