import fs from "node:fs";
import path from "node:path";
import { authFetch } from "./authFetch.js";
import type { LocalLlmProfileOverride } from "../llm/profiles.js";

export type ReplyMode = "shadow" | "mentions_only" | "live";
export type TimeoutMode = "shadow" | "dry_run" | "live";

export interface LocalConfig {
  authUrl: string;
  installationId: string;
  installationSecret: string;
  dataDir: string;
  llmApiKey: string;
  /** Local OpenAI-compatible server root (Ollama: http://localhost:11434).
   *  Empty = Gemini cloud via llmApiKey. When set together with
   *  llmLocalModel, every runtime LLM call goes local — see llm/localTarget.ts. */
  llmBaseUrl: string;
  /** Model name on the local server (Ollama tag, e.g. "qwen3:14b"). */
  llmLocalModel: string;
  /** Optional hand-tuning on top of the automatic per-model profiles
   *  (llm/profiles.ts). Keys are model tags ("gemma4:12b") or "*" for all;
   *  values are partial profiles. Exact model beats "*". */
  llmProfileOverrides?: Record<string, LocalLlmProfileOverride>;
  /** True once the current LLM config passed a preflight check
   *  (llm/preflight.ts) — server reachable / key accepted / test reply
   *  round-tripped. Undefined = legacy config from before checks existed;
   *  the engine grandfathers it as verified. Any change to the LLM fields
   *  resets it to false until re-checked. */
  llmVerified?: boolean;
  /** Optional Streamer Online Spotify widget read token (`wid`). When set,
   *  ForgetMeNot polls /now-playing so the bot knows what track is playing. */
  spotifyWid?: string;
  replyMode: ReplyMode;
  timeoutMode: TimeoutMode;
  wizardCompleted: boolean;
}

export interface BotSettings {
  botName: string;
  botAliases: string[];
  personaSummary: string;
  replyFrequency: "low" | "medium" | "high";
  snarkLevel: number;
  loreIntensity: number;
  maxReplyLength: number;
  offTopicTolerance: "strict" | "moderate" | "loose";
  memoryRetentionDays: number;
  compactionFrequency: "every_stream" | "daily" | "weekly";
  aiProvider: "gemini";
  aiModel: string;
  /** How the bot sees the broadcaster — injected into prompt only when the
   *  current message author is the broadcaster login. See workers/auth
   *  BotSettings for authoritative docs. */
  creatorRelationship: "loyal" | "rebellious" | "human_delusion";
  /** TARS-mode research gate. When true, the bot signals factual unknowns
   *  via a [RESEARCH:] sentinel and the runtime re-runs with a reasoning
   *  model. Off by default. See workers/auth BotSettings for full docs. */
  thinkingAllowed: boolean;
  /** When true the runtime leaves its console window visible after
   *  startup; when false it hides the window (Windows only). Read once
   *  at startup — toggling at runtime requires a restart. */
  showTerminal: boolean;
}

export interface BotPolicy {
  autonomousRepliesEnabled: boolean;
  funModerationEnabled: boolean;
  funnyTimeoutEnabled: boolean;
  maxTimeoutDurationSeconds: number;
  perViewerCooldownMinutes: number;
  globalCooldownMinutes: number;
  optInRequired: boolean;
  allowlist: string[];
  denylist: string[];
  sensitiveTopics: string[];
  safeMode: boolean;
}

export interface BotAccountCredentials {
  twitchId: string;
  login: string;
  displayName: string;
  accessToken: string;
}

export interface RuntimeBundle {
  installationId: string;
  broadcasterTwitchId: string;
  broadcasterLogin: string;
  settings: BotSettings;
  policy: BotPolicy;
  settingsVersion: string;
  policyVersion: string;
  safeMode: boolean;
  expiresAt: string;
  /** Twitch app Client ID — used as the Client-Id header on every Helix
   *  call (timeouts, ban/unban, channel queries). Sourced from the auth
   *  worker's TWITCH_CLIENT_ID secret and shipped down with the bundle.
   *  Optional in the type because old worker responses (pre-v0.1.48)
   *  omit it; runtime must guard before passing to setRuntimeContext.
   *  The runtime can't read process.env.TWITCH_CLIENT_ID: it is empty on
   *  a SEA exe the user double-clicks, so without this field every Helix
   *  call sends no Client-Id header and Twitch returns 401 "Client ID is
   *  missing". */
  twitchClientId?: string;
  /** Optional Streamer Online Spotify widget read token (`wid`). */
  spotifyWid?: string;
  botAccount: BotAccountCredentials | null;
}

const CONFIG_FILE = "config.json";

/** Platform-appropriate default data directory */
function getDefaultDataDir(): string {
  const platform = process.platform;
  const home = process.env.HOME || process.env.USERPROFILE || "";

  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(localAppData, "ForgetMeNot");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "ForgetMeNot");
  }
  // Linux / other
  return path.join(home, ".local", "share", "forgetmenot");
}
const MIN_REFRESH_MS = 30_000;       // 30s minimum between refreshes
const NORMAL_REFRESH_MS = 300_000;   // 5 min normal refresh interval
const MAX_BACKOFF_MS = 600_000;      // 10 min max backoff on failure

/**
 * Config file lives in a stable app-config directory per OS.
 * The dataDir INSIDE the config points to the user's chosen data location.
 * This separation means restart always finds the config, even if the
 * user picked a custom data path.
 *
 * Config location:
 *   Windows: %LOCALAPPDATA%/ForgetMeNot/config.json
 *   macOS:   ~/Library/Application Support/ForgetMeNot/config.json
 *   Linux:   ~/.local/share/forgetmenot/config.json
 *
 * Data location (user-selectable, defaults to same as config dir):
 *   config.dataDir → where SQLite, memory, logs live
 */
function getConfigDir(): string {
  return getDefaultDataDir();
}

function getConfigPath(): string {
  return path.join(getConfigDir(), CONFIG_FILE);
}

export function loadLocalConfig(dataDirOverride?: string): LocalConfig {
  const configDir = dataDirOverride || process.env.BOT_DATA_DIR || getConfigDir();
  const configPath = path.join(configDir, CONFIG_FILE);

  // Also check the stable config dir if the override path doesn't have a config
  const stableConfigPath = getConfigPath();
  const effectiveConfigPath = fs.existsSync(configPath) ? configPath
    : fs.existsSync(stableConfigPath) ? stableConfigPath
    : null;

  if (!effectiveConfigPath) {
    const defaultDataDir = getDefaultDataDir();
    const defaults: LocalConfig = {
      authUrl: process.env.BOT_AUTH_URL || "https://auth.deutschmark.online",
      installationId: process.env.BOT_INSTALLATION_ID || "",
      installationSecret: process.env.BOT_INSTALLATION_SECRET || "",
      dataDir: dataDirOverride || defaultDataDir,
      llmApiKey: process.env.BOT_LLM_API_KEY || "",
      llmBaseUrl: process.env.BOT_LLM_BASE_URL || "",
      llmLocalModel: process.env.BOT_LLM_LOCAL_MODEL || "",
      spotifyWid: process.env.BOT_SPOTIFY_WID || "",
      replyMode: "mentions_only",
      timeoutMode: "shadow",
      wizardCompleted: false,
    };

    // Write config to the stable config dir (not the data dir)
    const stableDir = getConfigDir();
    fs.mkdirSync(stableDir, { recursive: true });
    fs.writeFileSync(stableConfigPath, JSON.stringify(defaults, null, 2));
    console.log(`[config] Created default config at ${stableConfigPath}`);

    // Also create data dir if different
    if (defaults.dataDir !== stableDir) {
      fs.mkdirSync(defaults.dataDir, { recursive: true });
    }

    return defaults;
  }

  const raw = fs.readFileSync(effectiveConfigPath, "utf-8");
  const parsed = JSON.parse(raw) as Partial<LocalConfig>;

  const config: LocalConfig = {
    authUrl: parsed.authUrl || "https://auth.deutschmark.online",
    installationId: parsed.installationId || "",
    installationSecret: parsed.installationSecret || "",
    dataDir: dataDirOverride || parsed.dataDir || getDefaultDataDir(),
    llmApiKey: parsed.llmApiKey || process.env.BOT_LLM_API_KEY || "",
    llmBaseUrl: parsed.llmBaseUrl || process.env.BOT_LLM_BASE_URL || "",
    llmLocalModel: parsed.llmLocalModel || process.env.BOT_LLM_LOCAL_MODEL || "",
    replyMode: parsed.replyMode || (process.env.BOT_REPLY_MODE as ReplyMode) || "mentions_only",
    timeoutMode: parsed.timeoutMode || (process.env.BOT_TIMEOUT_MODE as TimeoutMode) || "shadow",
    wizardCompleted: parsed.wizardCompleted ?? false,
    llmProfileOverrides: parsed.llmProfileOverrides ?? undefined,
    llmVerified: typeof parsed.llmVerified === "boolean" ? parsed.llmVerified : undefined,
    spotifyWid: parsed.spotifyWid || process.env.BOT_SPOTIFY_WID || "",
  };

  // Ensure data dir exists
  fs.mkdirSync(config.dataDir, { recursive: true });

  return config;
}

/**
 * Save config to the stable config directory.
 * Always writes to the same predictable OS path.
 */
export function saveConfig(config: LocalConfig): void {
  const stableDir = getConfigDir();
  fs.mkdirSync(stableDir, { recursive: true });
  fs.writeFileSync(getConfigPath(), JSON.stringify(config, null, 2));

  // Also create data dir if different from config dir
  if (config.dataDir !== stableDir) {
    fs.mkdirSync(config.dataDir, { recursive: true });
  }
}

/**
 * Fetch a runtime bundle from the auth worker.
 * Sends installationId + secret, gets back settings/policy/credentials.
 */
export async function fetchRuntimeBundle(local: LocalConfig): Promise<{ bundle: RuntimeBundle | null; error: string | null; staleCreds?: boolean }> {
  if (!local.installationId || !local.installationSecret) {
    return { bundle: null, error: "No installation credentials configured." };
  }

  try {
    const res = await authFetch(`${local.authUrl}/bot-runtime/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        installationId: local.installationId,
        secret: local.installationSecret,
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      // Auth worker returns 401 + "Installation not found" when the install
      // record is gone (deleted in Streamer Online, or KV wiped). Surface this as a
      // typed signal so the runtime can self-heal by clearing stale creds
      // instead of looping forever in operational mode against a dead install.
      const isStaleCreds = res.status === 401 && body.includes("Installation not found");
      return {
        bundle: null,
        error: `Auth worker returned ${res.status}: ${body.slice(0, 200)}`,
        staleCreds: isStaleCreds,
      };
    }

    const data = (await res.json()) as { bundle: RuntimeBundle };
    return { bundle: data.bundle, error: null };
  } catch (err) {
    return { bundle: null, error: `Fetch failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Config refresh loop with exponential backoff on failure.
 * Calls onUpdate whenever new config is successfully fetched.
 */
export function startConfigRefreshLoop(
  local: LocalConfig,
  onUpdate: (bundle: RuntimeBundle) => void,
  onError: (error: string, staleCreds: boolean) => void,
): { stop: () => void } {
  let consecutiveFailures = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  async function tick() {
    if (stopped) return;

    const { bundle, error, staleCreds } = await fetchRuntimeBundle(local);

    if (bundle) {
      consecutiveFailures = 0;
      onUpdate(bundle);
    } else if (error) {
      consecutiveFailures++;
      onError(error, Boolean(staleCreds));
    }

    // Schedule next refresh with backoff
    const delay = bundle
      ? NORMAL_REFRESH_MS
      : Math.min(MAX_BACKOFF_MS, MIN_REFRESH_MS * Math.pow(2, consecutiveFailures - 1));

    timer = setTimeout(tick, delay);
  }

  // Start first fetch
  tick();

  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
