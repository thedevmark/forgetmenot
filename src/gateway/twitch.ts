/**
 * Twitch chat gateway — ingest-first.
 *
 * Connects to Twitch chat via tmi.js using bot account credentials.
 * Persists incoming messages to the events table and upserts viewers.
 * Does NOT send replies — that's Phase 3 (reply engine).
 */

import tmi from "tmi.js";
import crypto from "node:crypto";
import { getDb } from "../db/index.js";
import { setHealthFlags } from "../api/health.js";
import { onChatMessage } from "../reply/engine.js";
import { deriveIsMod } from "./badges.js";
import type { BotAccountCredentials } from "../runtime/config.js";

type TmiClient = InstanceType<typeof tmi.Client>;

interface GatewayUserstate {
  ["display-name"]?: string;
  ["user-id"]?: string;
  id?: string; // Twitch message UUID
  badges?: Record<string, string | undefined>;
  mod?: boolean;
  username?: string;
}

let client: TmiClient | null = null;
let currentChannel: string | null = null;
let currentAccessToken: string | null = null;
let chatScope: { key: string } | null = null;

export interface ChatSession {
  isCurrent(): boolean;
  sendMessage(text: string): void;
}

/** Bind asynchronous work to this connection's channel/bot identity. A
 *  same-identity credential refresh can continue it; stop/removal cannot. */
export function captureChatSession(): ChatSession {
  const captured = chatScope;
  const isCurrent = () => captured !== null && captured === chatScope;
  return { isCurrent, sendMessage: text => { if (isCurrent()) sendMessage(text); } };
}

export interface GatewayConfig {
  botAccount: BotAccountCredentials;
  broadcasterLogin: string;
}

/** Reconcile a runtime bundle's bot connection; null revokes the gateway. */
export function startGateway(config: GatewayConfig | null): void {
  if (!config) {
    stopGateway();
    return;
  }
  const channel = config.broadcasterLogin.toLowerCase();
  const key = JSON.stringify([channel, config.botAccount.twitchId, config.botAccount.login.toLowerCase()]);
  if (client && chatScope?.key === key && currentAccessToken === config.botAccount.accessToken) return;
  const nextScope = chatScope?.key === key ? chatScope : { key };
  if (client) {
    console.log("[twitch] Gateway already running, reconnecting...");
    stopGateway();
  }

  currentChannel = channel;

  const gateway = new tmi.Client({
    options: { debug: false },
    identity: {
      username: config.botAccount.login,
      password: `oauth:${config.botAccount.accessToken}`,
    },
    channels: [channel],
    connection: {
      reconnect: true,
      secure: true,
    },
  });
  client = gateway;
  currentAccessToken = config.botAccount.accessToken;
  chatScope = nextScope;
  const acceptsChannel = (incoming: string) => client === gateway
    && incoming.replace(/^#/, "").toLowerCase() === channel;

  gateway.on("connected", (_addr: string, _port: number) => {
    if (client !== gateway) return;
    console.log(`[twitch] Connected to #${channel} as ${config.botAccount.login}`);
    setHealthFlags({ twitchConnected: true });
  });

  gateway.on("disconnected", (reason: string) => {
    if (client !== gateway) return;
    console.log(`[twitch] Disconnected: ${reason}`);
    setHealthFlags({ twitchConnected: false });
  });

  gateway.on("message", (incomingChannel: string, userstate: GatewayUserstate, message: string, self: boolean) => {
    if (self || !acceptsChannel(incomingChannel)) return;

    const twitchUserId = userstate["user-id"] || "";
    const login = userstate.username || "";
    const displayName = userstate["display-name"] || login;
    const isMod = deriveIsMod(userstate);
    const isVip = userstate.badges?.vip === "1";

    // Persist event (idempotent via hash — survives reconnect replays)
    try {
      const db = getDb();
      // Use Twitch message UUID when available (best dedupe key).
      // Fallback: hash of user + content + 60s time bucket. The bucket catches
      // reconnect replay storms (which arrive within seconds) but lets a user
      // legitimately repeat the same message after a minute without collapsing.
      let eventHash: string;
      if (userstate.id) {
        eventHash = userstate.id;
      } else {
        const bucket = Math.floor(Date.now() / 60_000);
        eventHash = crypto.createHash("sha256")
          .update(`${twitchUserId}:${message}:${bucket}`)
          .digest("hex").slice(0, 16);
        console.warn("[twitch] Message missing userstate.id — using fallback hash");
      }

      const inserted = db.prepare(`
        INSERT OR IGNORE INTO events (event_type, twitch_user_id, message_text, source, importance_score, event_hash)
        VALUES ('chat_message', ?, ?, 'chat', 0.0, ?)
      `).run(twitchUserId, message, eventHash);

      // Skip if duplicate (reconnect replayed message)
      if (inserted.changes === 0) return;

      // Upsert viewer and promote returning chatters to regular once they
      // have spoken across ≥3 distinct days or sent ≥25 messages. Does not
      // alter opt_in_fun_moderation (explicit consent stays separate).
      db.prepare(`
        INSERT INTO viewers (
          twitch_user_id, login, display_name, is_mod, is_vip,
          message_count, visit_days, last_visit_day, last_seen_at
        )
        VALUES (?, ?, ?, ?, ?, 1, 1, date('now'), datetime('now'))
        ON CONFLICT(twitch_user_id) DO UPDATE SET
          login = excluded.login,
          display_name = excluded.display_name,
          is_mod = excluded.is_mod,
          is_vip = excluded.is_vip,
          message_count = viewers.message_count + 1,
          visit_days = CASE
            WHEN viewers.last_visit_day IS NULL OR viewers.last_visit_day != date('now')
            THEN viewers.visit_days + 1
            ELSE viewers.visit_days
          END,
          last_visit_day = date('now'),
          is_regular = CASE
            WHEN viewers.is_regular = 1
              OR (viewers.message_count + 1) >= 25
              OR (CASE WHEN viewers.last_visit_day IS NULL OR viewers.last_visit_day != date('now') THEN viewers.visit_days + 1 ELSE viewers.visit_days END) >= 3
            THEN 1
            ELSE 0
          END,
          trust_level = CASE
            WHEN viewers.trust_level IN ('unknown', 'new')
              AND (
                viewers.is_regular = 1
                OR (viewers.message_count + 1) >= 25
                OR (CASE WHEN viewers.last_visit_day IS NULL OR viewers.last_visit_day != date('now') THEN viewers.visit_days + 1 ELSE viewers.visit_days END) >= 3
              )
            THEN 'regular'
            ELSE viewers.trust_level
          END,
          last_seen_at = datetime('now')
      `).run(twitchUserId, login, displayName, isMod ? 1 : 0, isVip ? 1 : 0);
    } catch (err) {
      console.error("[twitch] Failed to persist event:", err);
    }

    // Fire-and-forget reply engine evaluation
    void onChatMessage(login, twitchUserId, message);
  });

  gateway.on("join", (incomingChannel: string, username: string, self: boolean) => {
    if (self || !acceptsChannel(incomingChannel)) return;
    // Lightweight viewer tracking — just update last_seen
    try {
      getDb().prepare(`
        UPDATE viewers SET last_seen_at = datetime('now') WHERE login = ?
      `).run(username.toLowerCase());
    } catch { /* ignore */ }
  });

  gateway.connect().catch((err: unknown) => {
    if (client !== gateway) return;
    console.error("[twitch] Connection failed:", err);
    setHealthFlags({ twitchConnected: false });
  });
}

export function stopGateway(): void {
  chatScope = null;
  currentAccessToken = null;
  if (client) {
    const previous = client;
    client = null;
    currentChannel = null;
    // Retire admission before disconnect(), which can synchronously emit events.
    previous.disconnect().catch(() => {});
    setHealthFlags({ twitchConnected: false });
    console.log("[twitch] Gateway stopped.");
  }
}

export function sendMessage(text: string): void {
  if (!client || !currentChannel) {
    console.warn("[twitch] Cannot send — not connected.");
    return;
  }
  client.say(currentChannel, text).catch((err: unknown) => {
    console.error("[twitch] Failed to send message:", err);
  });
}

export function isConnected(): boolean {
  return client !== null && client.readyState() === "OPEN";
}
