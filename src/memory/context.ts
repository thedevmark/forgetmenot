/**
 * Memory context builder.
 *
 * Pulls recent events + viewer notes + channel state from SQLite
 * and assembles a compact context object for the LLM prompt.
 */

import { getDb } from "../db/index.js";
import { getCurrentSessionId } from "./channel.js";
import type { SourceKind } from "./notes.js";

interface ViewerContext {
  login: string;
  displayName: string;
  trustLevel: string;
  isRegular: boolean;
  isMod: boolean;
  isVip: boolean;
  optInFunModeration: boolean;
  messageCount?: number;
  visitDays?: number;
  notes: string[];
  /** Parallel array — note row IDs in the same order as `notes`. Used by
   *  eval scoring and production observability. Prompt rendering ignores it. */
  noteIds: number[];
  /** Parallel array — provenance kind for each note in `notes`, same
   *  order. `null` for legacy rows written before schema v3. Used by the
   *  prompt renderer to tag notes [said] / [reported] / [guess]. */
  noteKinds: Array<SourceKind | null>;
  /** The target viewer's own last messages, oldest first. Twitch convention:
   *  people split thoughts across multiple lines then @-tag the bot to
   *  demand an answer — so the bot needs to see what they just said BEFORE
   *  the @-line to know what they're asking about. Separate from the
   *  channel-wide `recentMessages` so it survives chat-trim in busy streams. */
  recentOwnMessages: string[];
}

interface EpisodeEntry {
  summary: string;
  startedAt: string;
  /** Which stream this episode belongs to: "current", "previous", or null (legacy/unknown). */
  stream: "current" | "previous" | null;
}

/** Recap of the previous stream session, if one exists. */
interface PreviousStreamContext {
  recap: string | null;
  title: string | null;
  category: string | null;
  endedAt: string;
}

export interface ReplyContext {
  recentMessages: Array<{ login: string; text: string; at: string }>;
  targetViewer: ViewerContext | null;
  channelTitle: string | null;
  channelCategory: string | null;
  recentEpisodes: string[];
  /** Structured episodes with stream session context. Budget/prompt uses
   *  this for labeled rendering; recentEpisodes kept for backwards compat. */
  episodes: EpisodeEntry[];
  previousStream: PreviousStreamContext | null;
  recentNotes: string[];
  /** Parallel array — channel note row IDs in the same order as `recentNotes`. */
  recentNoteIds: number[];
  /** Parallel array — provenance kind for each channel note. See
   *  ViewerContext.noteKinds for semantics. */
  recentNoteKinds: Array<SourceKind | null>;
  /** Active channel running jokes (scope='running_joke'). */
  runningJokes?: string[];
  runningJokeIds?: number[];
  runningJokeKinds?: Array<SourceKind | null>;
  /** The bot's last few replies, oldest first. Surfaced in the prompt as
   *  an explicit "you just said these — DO NOT repeat openers, structure,
   *  or specific phrasing" instruction. Without this, gemini happily reuses
   *  "Oh, X" / "How precious" / "sweetie" forever. */
  recentBotReplies: string[];
  /** Derived channel history (first tracked stream, total tracked). Surfaced
   *  so temporal questions ("when was my first stream?") get a real answer
   *  instead of a fabricated date or a flat "I don't know". */
  channelFacts: { firstStreamAt: string | null; streamCount: number };
}

/**
 * Build context for a reply to a specific user's message.
 *
 * `staleDays`: notes whose last_confirmed_at is older than this are excluded
 * from the retrieval window. Notes that fall out of the window aren't
 * deleted — they're just not surfaced to the LLM. A later re-extraction
 * that matches the same fact will bump last_confirmed_at and revive it.
 * Default 90 days; override from settings.memoryRetentionDays at the
 * caller site.
 */
export function buildReplyContext(
  targetLogin: string,
  targetTwitchId: string,
  maxMessages: number = 20,
  staleDays: number = 90,
  botLogin?: string,
): ReplyContext {
  const db = getDb();
  const effectiveBotLogin = (botLogin && botLogin.trim()) ? botLogin.trim().toLowerCase() : "bot";

  // Recent chat messages (working set), interleaved chronologically with the
  // bot's own replies so multi-turn threads keep both sides of the exchange.
  const recentMessages = db
    .prepare(`
      SELECT login, text, at FROM (
        SELECT v.login AS login, e.message_text AS text, e.occurred_at AS at, 0 AS is_bot, e.id AS seq
        FROM events e
        LEFT JOIN viewers v ON v.twitch_user_id = e.twitch_user_id
        WHERE e.event_type = 'chat_message'
        UNION ALL
        SELECT ? AS login, bm.reply_text AS text, bm.occurred_at AS at, 1 AS is_bot, bm.id AS seq
        FROM bot_messages bm
        WHERE bm.reply_text IS NOT NULL
          AND TRIM(bm.reply_text) != ''
          AND TRIM(bm.reply_text) != 'Hm.'
          AND bm.occurred_at >= COALESCE((SELECT MIN(occurred_at) FROM (SELECT occurred_at FROM events WHERE event_type = 'chat_message' ORDER BY occurred_at DESC LIMIT ?)), '1970-01-01')
      )
      ORDER BY at DESC, is_bot DESC, seq DESC
      LIMIT ?
    `)
    .all(effectiveBotLogin, maxMessages, maxMessages) as Array<{ login: string | null; text: string; at: string }>;

  // Reverse so oldest is first (chronological order for the prompt)
  recentMessages.reverse();

  // Target viewer profile
  let targetViewer: ViewerContext | null = null;
  const viewer = db
    .prepare(`SELECT * FROM viewers WHERE twitch_user_id = ? OR login = ?`)
    .get(targetTwitchId, targetLogin.toLowerCase()) as Record<string, unknown> | undefined;

  if (viewer) {
    // Load semantic notes for this viewer.
    // subject_id is the lowercase login (matches how memory/notes.ts writes them
    // — see notes.ts line 127). Using twitch_user_id here returns nothing.
    // Stale filter: note must have been confirmed within the retention
    // window. Sliding window — a stale note that gets re-confirmed via
    // the dedup path re-enters the retrieval set automatically because
    // its last_confirmed_at jumps to now.
    // Confidence-scaled retention window (Phase 5b): high-confidence notes
    // survive longer than low-confidence ones. Effective window in days =
    // staleDays * (0.5 + confidence), so confidence=1.0 → 1.5× window,
    // confidence=0.5 → 1.0× window, confidence=0.4 → 0.9× window.
    // Retrieval rank = confidence * recency_factor (ORDER BY unchanged).
    const effectiveStaleDays = Math.max(1, Math.round(staleDays));
    const notes = db
      .prepare(`
        SELECT id, fact, source_kind FROM semantic_notes
        WHERE scope = 'viewer' AND subject_id = ? AND status = 'active'
          AND (julianday('now') - julianday(last_confirmed_at)) <= ? * (0.5 + confidence)
        ORDER BY (confidence * (1.0 / (1.0 + (julianday('now') - julianday(last_confirmed_at)) / 7.0))) DESC,
                 last_confirmed_at DESC
        LIMIT 10
      `)
      .all(String(viewer.login || "").toLowerCase(), effectiveStaleDays) as Array<{ id: number; fact: string; source_kind: string | null }>;

    // Target viewer's own recent chat messages. On Twitch, users frequently
    // split a single thought across multiple messages ("wait", "actually",
    // "@bot what I meant was..."), then @-tag the bot to force a reply. If
    // we only show the single @-message, the bot has no idea what they're
    // actually asking. Pull their last 5 messages so the intent is visible.
    const ownMsgs = db
      .prepare(`
        SELECT message_text AS text FROM events
        WHERE event_type = 'chat_message' AND twitch_user_id = ?
        ORDER BY occurred_at DESC
        LIMIT 5
      `)
      .all(targetTwitchId) as Array<{ text: string }>;
    ownMsgs.reverse();

    targetViewer = {
      login: String(viewer.login || ""),
      displayName: String(viewer.display_name || viewer.login || ""),
      trustLevel: String(viewer.trust_level || "unknown"),
      isRegular: Boolean(viewer.is_regular),
      isMod: Boolean(viewer.is_mod),
      isVip: Boolean(viewer.is_vip),
      optInFunModeration: Boolean(viewer.opt_in_fun_moderation),
      messageCount: typeof viewer.message_count === "number" ? viewer.message_count : Number(viewer.message_count || 0),
      visitDays: typeof viewer.visit_days === "number" ? viewer.visit_days : Number(viewer.visit_days || 1),
      notes: notes.map((n) => n.fact),
      noteIds: notes.map((n) => Number(n.id)),
      noteKinds: notes.map((n) => normalizeKind(n.source_kind)),
      recentOwnMessages: ownMsgs.map((m) => m.text),
    };
  }

  // Channel state
  const channel = db
    .prepare("SELECT stream_title, stream_category FROM channel_state LIMIT 1")
    .get() as { stream_title: string | null; stream_category: string | null } | undefined;

  // Recent episodes (mid-term memory) — session-aware retrieval.
  // Pull up to 2 from the current stream session + 1 from the previous,
  // so the LLM can distinguish "now" from "last time." Falls back to the
  // old "last 3 by time" query when no session is active (legacy/unknown).
  const activeSessionId = getCurrentSessionId();

  const currentEpisodes = activeSessionId != null
    ? db.prepare(`
        SELECT summary, started_at FROM episodes
        WHERE status = 'active' AND summary IS NOT NULL AND stream_session_id = ?
        ORDER BY started_at DESC LIMIT 2
      `).all(activeSessionId) as Array<{ summary: string; started_at: string }>
    : db.prepare(`
        SELECT summary, started_at FROM episodes
        WHERE status = 'active' AND summary IS NOT NULL
        ORDER BY started_at DESC LIMIT 2
      `).all() as Array<{ summary: string; started_at: string }>;

  // Previous session: find the most recent closed session (not the current one)
  const prevSession = (activeSessionId != null
    ? db.prepare(`
        SELECT id, recap, title, category, ended_at FROM stream_sessions
        WHERE ended_at IS NOT NULL AND id != ?
        ORDER BY ended_at DESC LIMIT 1
      `).get(activeSessionId)
    : db.prepare(`
        SELECT id, recap, title, category, ended_at FROM stream_sessions
        WHERE ended_at IS NOT NULL
        ORDER BY ended_at DESC LIMIT 1
      `).get()
  ) as { id: number; recap: string | null; title: string | null; category: string | null; ended_at: string } | undefined;

  // Grab 1 episode from the previous session for more detail
  const prevEpisodes = prevSession
    ? db.prepare(`
        SELECT summary, started_at FROM episodes
        WHERE status = 'active' AND summary IS NOT NULL AND stream_session_id = ?
        ORDER BY started_at DESC LIMIT 1
      `).all(prevSession.id) as Array<{ summary: string; started_at: string }>
    : [];

  // currentEpisodes is DESC from query — reverse to chronological for prompt
  currentEpisodes.reverse();

  // Build structured episodes list (chronological current, then previous)
  const structuredEpisodes: EpisodeEntry[] = [
    ...currentEpisodes.map((e) => ({
      summary: e.summary,
      startedAt: e.started_at,
      stream: "current" as const,
    })),
    ...prevEpisodes.map((e) => ({
      summary: e.summary,
      startedAt: e.started_at,
      stream: "previous" as const,
    })),
  ];

  // Flat list for backwards compat (recentEpisodes)
  const episodes = [...currentEpisodes, ...prevEpisodes];

  const previousStream: PreviousStreamContext | null = prevSession
    ? {
        recap: prevSession.recap,
        title: prevSession.title,
        category: prevSession.category,
        endedAt: prevSession.ended_at,
      }
    : null;

  // Channel-level semantic notes — confidence-scaled retention window
  // (Phase 5b), same formula as viewer notes above: staleDays * (0.5 + confidence).
  // ORDER BY confidence*recency blend unchanged.
  const channelEffectiveStaleDays = Math.max(1, Math.round(staleDays));
  const channelNotes = db
    .prepare(`
      SELECT id, fact, source_kind FROM semantic_notes
      WHERE scope = 'channel' AND status = 'active'
        AND (julianday('now') - julianday(last_confirmed_at)) <= ? * (0.5 + confidence)
      ORDER BY (confidence * (1.0 / (1.0 + (julianday('now') - julianday(last_confirmed_at)) / 7.0))) DESC,
               last_confirmed_at DESC
      LIMIT 5
    `)
    .all(channelEffectiveStaleDays) as Array<{ id: number; fact: string; source_kind: string | null }>;

  // Active running jokes — extracted under scope='running_joke'. Given a
  // 2× retention window relative to ordinary notes because channel bits
  // stay relevant across multi-month breaks between streams.
  const runningJokeRows = db
    .prepare(`
      SELECT id, fact, source_kind FROM semantic_notes
      WHERE scope = 'running_joke' AND status = 'active'
        AND (julianday('now') - julianday(last_confirmed_at)) <= ? * 2 * (0.5 + confidence)
      ORDER BY (confidence * (1.0 / (1.0 + (julianday('now') - julianday(last_confirmed_at)) / 14.0))) DESC,
               last_confirmed_at DESC
      LIMIT 4
    `)
    .all(channelEffectiveStaleDays) as Array<{ id: number; fact: string; source_kind: string | null }>;

  // Bot's own recent replies to this viewer — fed back into the prompt so
  // the LLM sees its own pattern and breaks out of trope loops. Scoped
  // per-target (B4) so a busy chat doesn't dilute the "don't repeat
  // yourself to this person" signal.
  const recentBotReplies = getRecentBotReplies(targetTwitchId);

  const channelFacts = getChannelFacts();

  return {
    recentMessages: recentMessages.map((m) => ({
      login: m.login || "unknown",
      text: m.text,
      at: m.at,
    })),
    targetViewer,
    channelTitle: channel?.stream_title ?? null,
    channelCategory: channel?.stream_category ?? null,
    recentEpisodes: episodes.map((e) => e.summary),
    episodes: structuredEpisodes,
    previousStream,
    recentNotes: channelNotes.map((n) => n.fact),
    recentNoteIds: channelNotes.map((n) => Number(n.id)),
    recentNoteKinds: channelNotes.map((n) => normalizeKind(n.source_kind)),
    runningJokes: runningJokeRows.map((n) => n.fact),
    runningJokeIds: runningJokeRows.map((n) => Number(n.id)),
    runningJokeKinds: runningJokeRows.map((n) => normalizeKind(n.source_kind)),
    recentBotReplies,
    channelFacts,
  };
}

/** Derived channel history facts from the stream_sessions table. "first on
 *  record" = earliest tracked session (the bot only knows streams it has
 *  seen) — phrase downstream so we don't overclaim an absolute first-ever. */
export function getChannelFacts(): { firstStreamAt: string | null; streamCount: number } {
  try {
    const row = getDb()
      .prepare("SELECT MIN(started_at) AS first, COUNT(*) AS cnt FROM stream_sessions")
      .get() as { first: string | null; cnt: number } | undefined;
    return { firstStreamAt: row?.first ?? null, streamCount: Number(row?.cnt ?? 0) };
  } catch {
    return { firstStreamAt: null, streamCount: 0 };
  }
}

/** The bot's last few replies TO THIS VIEWER (oldest first), for the
 *  anti-repetition signal. Per-target so a busy chat doesn't dilute the
 *  "don't repeat yourself to this person" cue. */
export function getRecentBotReplies(targetTwitchId: string, limit: number = 5): string[] {
  try {
    return (getDb()
      .prepare(`SELECT reply_text FROM bot_messages WHERE viewer_target_id = ? ORDER BY id DESC LIMIT ?`)
      .all(targetTwitchId, limit) as Array<{ reply_text: string }>)
      .map((r) => r.reply_text)
      .reverse();
  } catch {
    return [];
  }
}

/** Coerce raw DB value to our SourceKind enum, returning null for unknown
 *  or legacy values. Keeps invalid data out of the prompt renderer. */
function normalizeKind(raw: string | null | undefined): SourceKind | null {
  if (raw === "self_claim" || raw === "reported" || raw === "inferred") return raw;
  return null;
}
