/**
 * SQLite schema for ForgetMeNot.
 *
 * Three-tier memory model:
 *   Tier 1: events (raw, TTL-pruned)
 *   Tier 2: episodes (mid-term summaries)
 *   Tier 3: semantic_notes (durable facts)
 *
 * Plus: viewers, action_logs, bot_messages, channel_state
 */

export const MIGRATIONS: string[] = [
  /* v1 — initial schema */
  `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS channel_state (
    broadcaster_twitch_id TEXT PRIMARY KEY,
    stream_title TEXT,
    stream_category TEXT,
    is_live INTEGER NOT NULL DEFAULT 0,
    last_sync_at TEXT
  );

  CREATE TABLE IF NOT EXISTS viewers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    twitch_user_id TEXT UNIQUE,
    login TEXT NOT NULL,
    display_name TEXT,
    first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    trust_level TEXT NOT NULL DEFAULT 'unknown',
    opt_in_fun_moderation INTEGER NOT NULL DEFAULT 0,
    is_regular INTEGER NOT NULL DEFAULT 0,
    is_mod INTEGER NOT NULL DEFAULT 0,
    is_vip INTEGER NOT NULL DEFAULT 0,
    notes_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_viewers_login ON viewers(login);

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    occurred_at TEXT NOT NULL DEFAULT (datetime('now')),
    twitch_user_id TEXT,
    message_text TEXT,
    source TEXT NOT NULL DEFAULT 'chat',
    importance_score REAL NOT NULL DEFAULT 0.0,
    ttl_expires_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_events_occurred ON events(occurred_at DESC);
  CREATE INDEX IF NOT EXISTS idx_events_user ON events(twitch_user_id);

  CREATE TABLE IF NOT EXISTS episodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    topic TEXT,
    participants_json TEXT,
    summary TEXT,
    importance_score REAL NOT NULL DEFAULT 0.0,
    source_event_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active'
  );
  CREATE INDEX IF NOT EXISTS idx_episodes_status ON episodes(status, started_at DESC);

  CREATE TABLE IF NOT EXISTS semantic_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id TEXT,
    category TEXT,
    fact TEXT NOT NULL,
    supporting_evidence TEXT,
    confidence REAL NOT NULL DEFAULT 0.5,
    status TEXT NOT NULL DEFAULT 'active',
    first_observed_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_confirmed_at TEXT NOT NULL DEFAULT (datetime('now')),
    superseded_by INTEGER REFERENCES semantic_notes(id)
  );
  CREATE INDEX IF NOT EXISTS idx_notes_scope ON semantic_notes(scope, subject_id, status);

  CREATE TABLE IF NOT EXISTS action_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    occurred_at TEXT NOT NULL DEFAULT (datetime('now')),
    action_type TEXT NOT NULL,
    target_twitch_user_id TEXT,
    target_login TEXT,
    reason TEXT,
    policy_result TEXT NOT NULL,
    proposed_by TEXT NOT NULL DEFAULT 'llm',
    executed INTEGER NOT NULL DEFAULT 0,
    execution_error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_actions_time ON action_logs(occurred_at DESC);

  CREATE TABLE IF NOT EXISTS bot_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    occurred_at TEXT NOT NULL DEFAULT (datetime('now')),
    reply_text TEXT NOT NULL,
    trigger_type TEXT,
    viewer_target_id TEXT,
    model_name TEXT,
    token_usage_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_messages_time ON bot_messages(occurred_at DESC);
  `,

  /* v2 — idempotency, persisted cooldowns, health tracking */
  `
  -- Event idempotency: prevent duplicate ingestion on reconnect
  ALTER TABLE events ADD COLUMN event_hash TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_events_hash ON events(event_hash);

  -- Action idempotency: prevent double-execution
  ALTER TABLE action_logs ADD COLUMN idempotency_key TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_actions_idempotency ON action_logs(idempotency_key);

  -- Persisted cooldowns: survive restarts
  CREATE TABLE IF NOT EXISTS cooldowns (
    key TEXT PRIMARY KEY,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Runtime health snapshots: track subsystem health over time
  CREATE TABLE IF NOT EXISTS health_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    captured_at TEXT NOT NULL DEFAULT (datetime('now')),
    chat_connected INTEGER NOT NULL DEFAULT 0,
    llm_healthy INTEGER NOT NULL DEFAULT 1,
    helix_healthy INTEGER NOT NULL DEFAULT 1,
    compaction_healthy INTEGER NOT NULL DEFAULT 1,
    auth_state TEXT NOT NULL DEFAULT 'unauthenticated',
    config_age_seconds INTEGER,
    active_viewers INTEGER NOT NULL DEFAULT 0,
    events_ingested INTEGER NOT NULL DEFAULT 0,
    replies_sent INTEGER NOT NULL DEFAULT 0,
    actions_denied INTEGER NOT NULL DEFAULT 0,
    actions_executed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_health_time ON health_snapshots(captured_at DESC);

  -- Compaction state: prevent overlapping runs
  CREATE TABLE IF NOT EXISTS compaction_state (
    key TEXT PRIMARY KEY,
    last_run_at TEXT,
    last_event_id INTEGER,
    status TEXT NOT NULL DEFAULT 'idle'
  );
  `,

  /* v3 — source-attributed notes
   *
   * Adds three columns to semantic_notes so every stored fact answers
   * "where did this come from?". Columns are nullable because every
   * pre-existing row has unknown provenance — treating "legacy" as a
   * distinct state keeps the bot from silently reclassifying old data.
   *
   *   source_kind        — 'self_claim' (speaker said it about themselves)
   *                        | 'reported'   (someone else said it about the subject)
   *                        | 'inferred'   (derived from behavior, not directly stated)
   *                        | NULL         (legacy row, provenance unknown)
   *   source_snippet     — ≤200 chars of the originating text (kept for
   *                        operator review + future selective prompt use;
   *                        NOT rendered in the default lore prompt)
   *   source_episode_id  — proper FK to episodes.id (the existing
   *                        supporting_evidence column held this as a
   *                        stringified number; keep it as fallback)
   *
   * ALTER TABLE ADD COLUMN is idempotent across reruns only via the
   * schema-version gate — this migration runs exactly once per install.
   */
  `
  ALTER TABLE semantic_notes ADD COLUMN source_kind TEXT;
  ALTER TABLE semantic_notes ADD COLUMN source_snippet TEXT;
  ALTER TABLE semantic_notes ADD COLUMN source_episode_id INTEGER REFERENCES episodes(id);
  CREATE INDEX IF NOT EXISTS idx_notes_source_episode ON semantic_notes(source_episode_id);
  `,

  /* v4 — stream sessions (cross-stream recall)
   *
   * Adds a stream_sessions table so episodes can be grouped by broadcast.
   * channel.ts detects is_live transitions via the Helix sync and opens/
   * closes sessions accordingly. On close, a recap is generated from the
   * session's episodes — this is the durable narrative memory that
   * survives after individual episodes age out of the retrieval window.
   *
   * episodes.stream_session_id is nullable: legacy episodes and episodes
   * created when the bot starts mid-stream (no transition detected) get
   * NULL, which retrieval handles gracefully by treating them as
   * "current or unknown" session.
   */
  `
  CREATE TABLE IF NOT EXISTS stream_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    ended_at TEXT,
    title TEXT,
    category TEXT,
    recap TEXT,
    episode_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_started ON stream_sessions(started_at DESC);

  ALTER TABLE episodes ADD COLUMN stream_session_id INTEGER REFERENCES stream_sessions(id);
  CREATE INDEX IF NOT EXISTS idx_episodes_session ON episodes(stream_session_id);
  `,

  /* v5 — reset stale is_mod: the gateway detects mods from
   *      badges.moderator, not the legacy userstate.mod tag.
   *
   * The old detection trusted userstate.mod, which Twitch IRC has
   * misreported as true for non-moderators (the recurring "bot thinks
   * viewer is a mod" bug). Every row currently marked is_mod=1 is suspect
   * because we can't tell which rows came from the bad signal vs. the rare
   * correct one. Clearing them all forces re-derivation from
   * badges.moderator on the next message from each viewer — safe because
   * the policy layer fails closed (treats non-mods as ordinary viewers,
   * not the reverse).
   */
  `
  UPDATE viewers SET is_mod = 0;
  `,

  /* v6 — unblock note extraction + track viewer regularity
   *
   * 1. episodes.notes_extracted_at: marks an episode as processed by
   *    extractNotes even when it yielded zero durable facts, so low-signal
   *    episodes never wedge the extraction queue on the same 3 rows forever.
   *    Backfill episodes that already produced at least one semantic note.
   * 2. viewers.message_count / visit_days / last_visit_day: lets the Twitch
   *    gateway automatically promote returning chatters to is_regular=1
   *    without touching opt_in_fun_moderation. Backfill existing regulars
   *    from recorded bot interactions and multi-day span.
   */
  `
  ALTER TABLE episodes ADD COLUMN notes_extracted_at TEXT;
  UPDATE episodes
     SET notes_extracted_at = datetime('now')
   WHERE id IN (
     SELECT DISTINCT CAST(supporting_evidence AS INTEGER)
     FROM semantic_notes
     WHERE supporting_evidence GLOB '[0-9]*'
   ) OR id IN (
     SELECT DISTINCT source_episode_id
     FROM semantic_notes
     WHERE source_episode_id IS NOT NULL
   );
  CREATE INDEX IF NOT EXISTS idx_episodes_notes_extracted ON episodes(status, notes_extracted_at, started_at DESC);

  ALTER TABLE viewers ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE viewers ADD COLUMN visit_days INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE viewers ADD COLUMN last_visit_day TEXT;

  UPDATE viewers
     SET is_regular = 1,
         trust_level = CASE WHEN trust_level IN ('unknown', 'new') THEN 'regular' ELSE trust_level END
   WHERE is_regular = 0
     AND (
       (SELECT COUNT(*) FROM bot_messages bm WHERE bm.viewer_target_id = viewers.twitch_user_id) >= 15
       OR (
         (julianday(last_seen_at) - julianday(first_seen_at)) >= 3.0
         AND (SELECT COUNT(*) FROM bot_messages bm WHERE bm.viewer_target_id = viewers.twitch_user_id) >= 5
       )
     );
  `,
];
