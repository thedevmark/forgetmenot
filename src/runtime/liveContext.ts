/**
 * Live stream awareness hub — rolling broadcaster speech tail + Spotify Now Playing.
 *
 * Keeps in-memory, ephemeral context that makes replies aware of what is
 * happening on stream right now (the song playing and what the broadcaster
 * just said on mic), without touching SQLite or blocking reply latency.
 */

export interface NowPlayingState {
  isPlaying: boolean;
  title?: string;
  artist?: string;
  updatedAt: number;
  source: "spotify" | "manual";
}

export interface SpeechEntry {
  text: string;
  at: number;
  source: string;
}

const DEFAULT_SPOTIFY_WORKER_URL = "https://auth.deutschmark.online/sp";
const SPEECH_TTL_MS = 90_000;
const SPEECH_MAX_LINES = 8;
const SPEECH_MAX_CHARS = 240;
const NOW_PLAYING_STALE_MS = 180_000;
const POLL_INTERVAL_MS = 20_000;
const POLL_BACKOFF_MS = 90_000;

const speechBuffer: SpeechEntry[] = [];
let nowPlaying: NowPlayingState | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let activePollWid: string | null = null;
let pollStopped = true;

function pruneSpeech(now: number = Date.now()): void {
  const cutoff = now - SPEECH_TTL_MS;
  while (speechBuffer.length > 0 && speechBuffer[0].at < cutoff) {
    speechBuffer.shift();
  }
}

/** Append a finalized line of broadcaster mic speech to the rolling tail. */
export function addSpeechLine(rawText: string, source: string = "mic", now: number = Date.now()): SpeechEntry | null {
  const cleaned = rawText
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, SPEECH_MAX_CHARS);
  if (cleaned.length < 2) return null;

  pruneSpeech(now);

  // Dedupe exact back-to-back repeats from speech engines re-emitting finals.
  const last = speechBuffer[speechBuffer.length - 1];
  if (last && last.text.toLowerCase() === cleaned.toLowerCase()) {
    last.at = now;
    return last;
  }

  const entry: SpeechEntry = { text: cleaned, at: now, source };
  speechBuffer.push(entry);
  if (speechBuffer.length > SPEECH_MAX_LINES) {
    speechBuffer.splice(0, speechBuffer.length - SPEECH_MAX_LINES);
  }
  return entry;
}

/** Return recent non-expired broadcaster speech lines, oldest first. */
export function getRecentSpeech(now: number = Date.now(), maxLines: number = SPEECH_MAX_LINES): string[] {
  pruneSpeech(now);
  return speechBuffer.slice(-maxLines).map((e) => e.text);
}

/** Full speech entries with timestamps for the localhost /context/live feed. */
export function getRecentSpeechEntries(now: number = Date.now()): SpeechEntry[] {
  pruneSpeech(now);
  return speechBuffer.slice();
}

export function clearSpeechBuffer(): void {
  speechBuffer.length = 0;
}

/** Set or clear Now Playing manually (e.g., via POST /context/now-playing). */
export function setManualNowPlaying(input: { isPlaying: boolean; title?: string; artist?: string } | null): NowPlayingState | null {
  if (!input || !input.isPlaying || !input.title?.trim()) {
    nowPlaying = null;
    return null;
  }
  nowPlaying = {
    isPlaying: true,
    title: input.title.trim().slice(0, 120),
    artist: input.artist?.trim().slice(0, 120) || undefined,
    updatedAt: Date.now(),
    source: "manual",
  };
  return nowPlaying;
}

/** Return the active track if fresh and currently playing, otherwise null. */
export function getNowPlaying(now: number = Date.now()): { title: string; artist?: string } | null {
  if (!nowPlaying || !nowPlaying.isPlaying || !nowPlaying.title) return null;
  if (now - nowPlaying.updatedAt > NOW_PLAYING_STALE_MS) return null;
  return { title: nowPlaying.title, artist: nowPlaying.artist };
}

export function getNowPlayingState(now: number = Date.now()): NowPlayingState | null {
  if (!nowPlaying) return null;
  if (now - nowPlaying.updatedAt > NOW_PLAYING_STALE_MS) return null;
  return nowPlaying;
}

/** Start gentle background polling of Streamer Online's Spotify worker.
 *  No-op when wid is empty. Safe to call repeatedly on config refreshes. */
export function startNowPlayingPoller(
  wid: string | undefined | null,
  workerUrl: string = process.env.BOT_SPOTIFY_WORKER_URL || DEFAULT_SPOTIFY_WORKER_URL,
): void {
  const trimmedWid = (wid || "").trim();
  if (!trimmedWid) {
    stopNowPlayingPoller();
    return;
  }
  if (!pollStopped && activePollWid === trimmedWid) return;

  stopNowPlayingPoller();
  activePollWid = trimmedWid;
  pollStopped = false;
  const base = workerUrl.replace(/\/+$/, "");

  const tick = async () => {
    if (pollStopped || activePollWid !== trimmedWid) return;
    let nextDelay = POLL_INTERVAL_MS;
    try {
      const res = await fetch(`${base}/now-playing?wid=${encodeURIComponent(trimmedWid)}`, {
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) {
        const raw = (await res.json()) as {
          isPlaying?: boolean;
          playing?: boolean;
          title?: string;
          name?: string;
          artist?: string;
        };
        const playing = Boolean(raw.isPlaying ?? raw.playing);
        const title = (raw.title ?? raw.name ?? "").trim();
        const artist = (raw.artist ?? "").trim();
        if (playing && title) {
          nowPlaying = {
            isPlaying: true,
            title: title.slice(0, 120),
            artist: artist ? artist.slice(0, 120) : undefined,
            updatedAt: Date.now(),
            source: "spotify",
          };
        } else if (nowPlaying?.source === "spotify") {
          nowPlaying = null;
        }
      } else if (res.status === 429 || res.status >= 500) {
        nextDelay = POLL_BACKOFF_MS;
      }
    } catch {
      nextDelay = POLL_BACKOFF_MS;
    }

    if (!pollStopped && activePollWid === trimmedWid) {
      pollTimer = setTimeout(() => void tick(), nextDelay);
    }
  };

  void tick();
  console.log("[live] Spotify Now Playing poller started.");
}

export function stopNowPlayingPoller(): void {
  pollStopped = true;
  activePollWid = null;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}
