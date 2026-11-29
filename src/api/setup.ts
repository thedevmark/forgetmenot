/**
 * First-run setup page — served on localhost when no config exists
 * or when installationId is empty.
 *
 * Primary action: "Connect with Twitch" (device-code pairing flow).
 * Advanced: manual credential entry for power users.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { saveConfig, type LocalConfig } from "../runtime/config.js";
import { requireSetupAuth } from "./auth.js";
import { preflightLlm, type PreflightRequest } from "../llm/preflight.js";

const execFileAsync = promisify(execFile);

// Native Windows folder picker. The browser can't be trusted with real
// disk paths (file inputs return fakepath), so the exe shows the dialog
// itself and hands the chosen path back. A throwaway topmost owner form
// forces the dialog to the foreground instead of behind the browser.
// STA is required by WinForms dialogs; powershell.exe 5.1 defaults MTA.
const PS_PICK_FOLDER = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }",
  "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
  "$d.Description = 'Where ForgetMeNot stores its data'",
  "$d.ShowNewFolderButton = $true",
  "if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }",
].join("; ");

async function pickFolderDialog(): Promise<string | null> {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-STA", "-Command", PS_PICK_FOLDER],
    // The call blocks until the user closes the dialog — timeout is the
    // patience budget, not a request timeout. windowsHide keeps the
    // PowerShell host window out of sight.
    { timeout: 600_000, windowsHide: true },
  );
  const picked = stdout.trim();
  return picked || null;
}

export function handleSetupRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  currentConfig: LocalConfig,
  onConfigSaved: (config: LocalConfig) => void,
): boolean {
  if (url.pathname === "/setup" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderSetupPage(currentConfig));
    return true;
  }

  // Native folder picker for the Data directory field (Windows only —
  // the Browse button isn't rendered elsewhere). Same-origin guard so a
  // random website can't pop dialogs on the machine. Blocks until the
  // user closes the dialog; null on cancel.
  if (url.pathname === "/setup/pick-folder" && req.method === "POST") {
    if (!requireSetupAuth(req, res, currentConfig)) return true;
    if (process.platform !== "win32") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ path: null }));
      return true;
    }
    void (async () => {
      try {
        const path = await pickFolderDialog();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ path }));
      } catch {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ path: null }));
      }
    })();
    return true;
  }

  // Preflight check for the AI setup — runs whatever the user has typed
  // (falling back to the stored key when the field was left blank) through
  // llm/preflight.ts and returns a verdict + fix hint. Same-origin page
  // JS passes requireSetupAuth; nothing secret is returned.
  if (url.pathname === "/setup/llm-check" && req.method === "POST") {
    if (!requireSetupAuth(req, res, currentConfig)) return true;
    let body = "";
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      void (async () => {
        try {
          const parsed = JSON.parse(body || "{}") as Partial<PreflightRequest>;
    const result = await preflightLlm({
            apiKey: parsed.apiKey || currentConfig.llmApiKey || process.env.BOT_LLM_API_KEY || "",
            baseUrl: parsed.baseUrl ?? "",
            model: parsed.model ?? "",
            cloudModel: parsed.cloudModel,
          });
            // Only prefix a PASSING check — failures already explain
            // what happened to the start attempt itself.
            if (result.autoStarted && result.ok) {
              result.detail = "Started Ollama automatically. " + result.detail;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : "Check failed" }));
        }
      })();
    });
    return true;
  }

  if (url.pathname === "/setup" && req.method === "POST") {
    if (!requireSetupAuth(req, res, currentConfig)) return true;
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      void (async () => {
      try {
        const parsed = JSON.parse(body) as Partial<LocalConfig>;
        const REPLY_MODES = ["shadow", "mentions_only", "live"] as const;
        const TIMEOUT_MODES = ["shadow", "dry_run", "live"] as const;

        // Final LLM creds this save would produce (blank key = keep
        // existing, explicit empty baseUrl/model = cleared override).
        const finalKey = parsed.llmApiKey?.trim() || currentConfig.llmApiKey || process.env.BOT_LLM_API_KEY || "";
        const finalBaseUrl = parsed.llmBaseUrl !== undefined ? parsed.llmBaseUrl.trim() : currentConfig.llmBaseUrl;
        const finalModel = parsed.llmLocalModel !== undefined ? parsed.llmLocalModel.trim() : currentConfig.llmLocalModel;

        // The key field is blanked in the UI when a key is already stored,
        // so "changed" for the key means: a non-empty entry that differs.
        const typedKey = parsed.llmApiKey?.trim() ?? "";
        const keyChanged = typedKey !== "" && typedKey !== currentConfig.llmApiKey;
        const llmFieldsChanged =
          keyChanged
          || finalBaseUrl !== currentConfig.llmBaseUrl
          || finalModel !== currentConfig.llmLocalModel;

        // Fail-closed: whenever the LLM config is changing, prove it works
        // before persisting. Hard fail → 400 with the fix hint; pass →
        // llmVerified=true; soft (Google busy) → not claimed, not blocked.
        // Unchanged config keeps its existing verification state.
        let llmVerified = currentConfig.llmVerified;
        if (llmFieldsChanged && (finalKey || finalBaseUrl)) {
          const check = await preflightLlm({
            apiKey: finalKey,
            baseUrl: finalBaseUrl,
            model: finalModel,
          });
          if (!check.ok && !check.soft) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: check.detail, stage: check.stage, fixHint: check.fixHint, step: "llm_check" }));
            return;
          }
          llmVerified = check.ok ? true : undefined;
        }

        const updated: LocalConfig = {
          authUrl: parsed.authUrl?.trim() || currentConfig.authUrl,
          installationId: parsed.installationId?.trim() || currentConfig.installationId,
          installationSecret: parsed.installationSecret?.trim() || currentConfig.installationSecret,
          dataDir: parsed.dataDir?.trim() || currentConfig.dataDir,
          llmApiKey: parsed.llmApiKey?.trim() || currentConfig.llmApiKey,
          // Local LLM (Ollama etc.) — empty = Gemini cloud. Explicit
          // empty-string sends clear an override; absence preserves it.
          llmBaseUrl: finalBaseUrl,
          llmLocalModel: finalModel,
          // Hand-tuned profile overrides are managed directly in
          // config.json — round-trip them so a setup-page save never
          // silently drops the user's tuning.
          llmProfileOverrides: currentConfig.llmProfileOverrides,
          llmVerified,
          spotifyWid: parsed.spotifyWid !== undefined ? parsed.spotifyWid.trim() : currentConfig.spotifyWid,
          // Runtime modes are now driven from Streamer Online via this endpoint.
          // Validated against the known-good lists so a typo can't silently
          // degrade behavior.
          replyMode: (REPLY_MODES as readonly string[]).includes(parsed.replyMode as string)
            ? (parsed.replyMode as LocalConfig["replyMode"])
            : currentConfig.replyMode,
          timeoutMode: (TIMEOUT_MODES as readonly string[]).includes(parsed.timeoutMode as string)
            ? (parsed.timeoutMode as LocalConfig["timeoutMode"])
            : currentConfig.timeoutMode,
          wizardCompleted: currentConfig.wizardCompleted,
        };

        saveConfig(updated);
        onConfigSaved(updated);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, dataDir: updated.dataDir }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : "Invalid input" }));
      }
      })();
    });
    return true;
  }

  return false;
}

function renderSetupPage(config: LocalConfig): string {
  const isConfigured = !!(config.installationId && config.installationSecret);
  // A screenshot or accidental screenshare
  // of localhost:7331/setup would otherwise leak the LLM API key and
  // installation secret in cleartext via DOM `value=` attributes. We render
  // a "configured / not configured" state instead, and the POST handler
  // preserves the existing value when the field is left blank.
  const hasLlmKey = !!config.llmApiKey;
  const hasInstallationSecret = !!config.installationSecret;
  const llmKeyPlaceholder = hasLlmKey
    ? "Already set — paste a new key to replace"
    : "Gemini or OpenAI API key";
  const installationSecretPlaceholder = hasInstallationSecret
    ? "Already set — paste a new secret to replace"
    : "Paste from Streamer Online";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ForgetMeNot Setup</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #0e1116; color: #e4e4e7; min-height: 100vh; display: flex; align-items: center; justify-content: center; }
  .card { background: #171a20; border: 1px solid #262a33; border-radius: 14px; padding: 32px; max-width: 520px; width: 100%; }
  h1 { font-size: 20px; font-weight: 700; margin-bottom: 4px; }
  .subtitle { font-size: 13px; color: #71717a; margin-bottom: 24px; }
  .section { margin-top: 24px; }
  .section-title { font-size: 12px; font-weight: 600; color: #71717a; text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 12px; }
  label { display: block; font-size: 11px; font-weight: 600; color: #71717a; text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 6px; margin-top: 16px; }
  input, textarea { width: 100%; padding: 10px 14px; font-size: 13px; background: #1d2128; border: 1px solid #333a47; border-radius: 8px; color: #f1f3f5; outline: none; font-family: inherit; }
  input:focus, textarea:focus { border-color: #4a5060; }
  .hint { font-size: 10px; color: #6c727e; margin-top: 4px; }
  .btn { display: inline-flex; align-items: center; gap: 8px; padding: 12px 24px; font-size: 14px; font-weight: 600; border: none; border-radius: 8px; cursor: pointer; transition: background 150ms; }
  .btn-twitch { background: #f1f3f5; color: #0e1116; width: 100%; justify-content: center; }
  .btn-twitch:hover { background: #d8dce2; }
  .btn-twitch:disabled { background: #27272a; color: #52525b; cursor: default; }
  .btn-primary { background: #f1f3f5; color: #0e1116; }
  .btn-primary:hover { background: #d8dce2; }
  .btn-primary:disabled { background: #27272a; color: #52525b; cursor: default; }
  .btn-sm { padding: 10px 20px; font-size: 13px; }
  .status { margin-top: 16px; padding: 10px 14px; border-radius: 8px; font-size: 12px; line-height: 1.5; }
  .status-ok { background: #1d2128; border: 1px solid #333a47; color: #c6ccd6; }
  .status-info { background: #1d2128; border: 1px solid #333a47; color: #c6ccd6; }
  .status-err { background: #1d2128; border: 1px solid #3d3a3a; color: #e8a4a4; }
  .status-warn { background: #1d2128; border: 1px solid #3d3a3a; color: #e3c08a; }
  .pairing-code { font-family: 'SF Mono', 'Fira Code', monospace; font-size: 18px; font-weight: 700; letter-spacing: 0.1em; color: #fafafa; }
  .configured { color: #98a0ad; font-size: 11px; }
  .unconfigured { color: #6c727e; font-size: 11px; }
  .divider { border: none; border-top: 1px solid #27272a; margin: 24px 0; }
  .choice { display: block; width: 100%; text-align: left; padding: 12px 14px; background: #09090b; border: 1px solid #27272a; border-radius: 8px; color: #e4e4e7; cursor: pointer; font-family: inherit; }
  .choice + .choice { margin-top: 8px; }
  .choice:hover { border-color: #4a5060; }
  .choice.selected { border-color: #aab1be; }
  .choice-name { display: block; font-size: 13px; font-weight: 600; }
  .choice-desc { display: block; font-size: 11px; color: #71717a; margin-top: 2px; font-weight: 400; }
  .llm-group { display: none; margin-top: 12px; }
  .llm-group.open { display: block; }
  /* Same rationale as the wizard: the card is viewport-centered, so the
     1-field vs 2-field height difference re-centered the whole page on
     every choice switch. Reserve the taller group's height. */
  .llm-slots { min-height: 140px; }
  .llm-slots .llm-group { margin-top: 0; }
  .dir-row { display: flex; gap: 8px; align-items: stretch; }
  .dir-row input { flex: 1; }
  .dir-browse { flex: 0 0 auto; min-width: 86px; margin-top: 0; font-size: 13px; font-weight: 500; }
  .info { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; margin-left: 5px; vertical-align: -1px; border: 1px solid #4a5060; border-radius: 50%; color: #98a0ad; font-size: 9px; font-weight: 700; cursor: help; }
  .info:hover, .info:focus { color: #a1a1aa; border-color: #52525b; outline: none; }
  .info .tip { display: none; position: absolute; top: 100%; left: 50%; transform: translateX(-50%); width: 230px; margin-top: 4px; padding: 8px 10px; background: #09090b; border: 1px solid #27272a; border-radius: 8px; color: #a1a1aa; font-size: 11px; font-weight: 400; line-height: 1.5; text-transform: none; letter-spacing: normal; z-index: 10; }
  .info:hover .tip, .info:focus .tip { display: block; }
  .info .tip a { color: #d3d9e3; text-decoration: underline; text-underline-offset: 3px; }
  .btn-check { background: #09090b; border: 1px solid #27272a; color: #e4e4e7; margin-top: 12px; }
  .btn-check:hover { border-color: #4a5060; }
  .btn-check:disabled { color: #52525b; cursor: default; }
  .advanced-toggle { background: none; border: none; color: #71717a; font-size: 12px; cursor: pointer; padding: 4px 0; text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; }
  .advanced-toggle:hover { color: #a1a1aa; }
  .advanced-content { display: none; }
  .advanced-content.open { display: block; }
</style>
</head>
<body>
<div class="card">
  <h1>ForgetMeNot</h1>
  <p class="subtitle">
    ${isConfigured ? '<span class="configured">● Connected</span>' : '<span class="unconfigured">● Not connected</span>'}
  </p>

  <!-- Primary: Connect with Twitch -->
  <div id="pairingSection">
    <button class="btn btn-twitch" id="pairBtn" onclick="startPairing()" ${isConfigured ? 'style="display:none"' : ""}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 0L0 2.5V13.5H4V16L6.5 13.5H8.5L14 8V0H1.5ZM12.5 7.5L10 10H8L5.75 12.25V10H3V1.5H12.5V7.5Z"/><path d="M10.5 3.5H9V7.5H10.5V3.5Z"/><path d="M7.25 3.5H5.75V7.5H7.25V3.5Z"/></svg>
      Connect with Twitch
    </button>
    <div id="pairingStatus"></div>
  </div>

  <hr class="divider">

  <!-- Always visible: Data dir + AI setup -->
  <label>Data directory ${infoTip("SQLite database, memory, and logs live here.")}</label>
  <div class="dir-row">
    <input type="text" id="dataDir" value="${escapeHtml(config.dataDir)}" placeholder="C:\\Users\\You\\AppData\\Local\\ForgetMeNot">
    ${process.platform === "win32" ? '<button type="button" class="btn btn-check dir-browse" id="dataDirBrowse" onclick="pickDataDir()">Browse…</button>' : ""}
  </div>

  <label>AI model</label>
  <div>
    <button type="button" class="choice" id="presetGemini" onclick="pickPreset('gemini')">
      <span class="choice-name">Gemini</span>
      <span class="choice-desc">Cloud. Free key from Google.</span>
    </button>
    <button type="button" class="choice" id="presetGemma" onclick="pickPreset('gemma')">
      <span class="choice-name">Gemma</span>
      <span class="choice-desc">On this PC via Ollama. No key, no cloud. 12 GB+ memory.</span>
    </button>
    <button type="button" class="choice" id="presetQwen" onclick="pickPreset('qwen')">
      <span class="choice-name">Qwen</span>
      <span class="choice-desc">On this PC via Ollama. No key, no cloud.</span>
    </button>
  </div>

  <div class="llm-slots">
    <div class="llm-group" id="llmGroupGemini">
      <label>Gemini API key ${infoTip("Gemini cloud option. Get a free key from <a href='https://aistudio.google.com/apikey' target='_blank'>Google AI Studio</a>.")}</label>
      <input type="password" id="llmApiKey" value="" placeholder="${escapeHtml(llmKeyPlaceholder)}" autocomplete="off">
    </div>

    <div class="llm-group" id="llmGroupLocal">
      <label>Ollama address</label>
      <input type="text" id="llmBaseUrl" value="${escapeHtml(config.llmBaseUrl)}" placeholder="http://localhost:11434" autocomplete="off">
      <label>Model ${infoTip("If Ollama is installed, ForgetMeNot starts it by itself — no need to keep the app open. The Check only fails when the model itself is missing. Smaller tags of the same model run on smaller machines (gemma4:4b on 8 GB).")}</label>
      <input type="text" id="llmLocalModel" value="${escapeHtml(config.llmLocalModel)}" placeholder="gemma4:12b" autocomplete="off">
    </div>
  </div>

  <button type="button" class="btn btn-check" id="checkBtn" onclick="checkLlm()">Check</button>
  <div id="llmCheckStatus">${config.llmVerified ? '<div class="status status-ok">Verified — the bot is running on this setup.</div>' : ""}</div>

  <p class="hint" style="margin-top: 16px">Want the full walkthrough again — personality, safety, rollout? <a href="/wizard" style="color: #d3d9e3; text-decoration: underline; text-underline-offset: 3px;">Re-run the onboarding wizard</a>. Your connection and settings stay intact unless you change them there.</p>

  <!-- Collapsible: Manual credentials -->
  <hr class="divider">
  <button class="advanced-toggle" onclick="toggleAdvanced()">&#9654; Advanced / Manual Setup</button>
  <div id="advancedContent" class="advanced-content">
    <label>Installation ID</label>
    <input type="text" id="installationId" value="${escapeHtml(config.installationId)}" placeholder="Paste from Streamer Online">

    <label>Installation Secret ${hasInstallationSecret ? '<span class="configured">● configured</span>' : '<span class="unconfigured">● not set</span>'}</label>
    <input type="password" id="installationSecret" value="" placeholder="${escapeHtml(installationSecretPlaceholder)}" autocomplete="off">
    <p class="hint">From the Streamer Online Chat Bot → Settings → ForgetMeNot connections.</p>

    <label>Auth URL</label>
    <input type="text" id="authUrl" value="${escapeHtml(config.authUrl)}" placeholder="https://auth.deutschmark.online">
    <p class="hint">Leave default unless you're self-hosting.</p>

    <label>Spotify Widget ID (wid) ${infoTip("Optional. Paste the wid token from your Streamer Online Spotify player URL so the bot knows what track is playing.")}</label>
    <input type="text" id="spotifyWid" value="${escapeHtml(config.spotifyWid || "")}" placeholder="Optional opaque wid token">

    <button class="btn btn-primary btn-sm" id="saveBtn" onclick="saveConfig()" style="margin-top: 16px">Save</button>
  </div>

  <div id="saveStatus"></div>
</div>

<script>
let pairingPollTimer = null;

async function startPairing() {
  const btn = document.getElementById('pairBtn');
  const status = document.getElementById('pairingStatus');
  btn.disabled = true;
  btn.textContent = 'Starting...';

  try {
    const res = await fetch('/setup/pair', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to start pairing');
    // Start polling for status
    pollPairingStatus();
  } catch (err) {
    status.className = 'status status-err';
    status.textContent = 'Error: ' + err.message;
    btn.disabled = false;
    btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 0L0 2.5V13.5H4V16L6.5 13.5H8.5L14 8V0H1.5ZM12.5 7.5L10 10H8L5.75 12.25V10H3V1.5H12.5V7.5Z"/><path d="M10.5 3.5H9V7.5H10.5V3.5Z"/><path d="M7.25 3.5H5.75V7.5H7.25V3.5Z"/></svg> Connect with Twitch';
  }
}

function pollPairingStatus() {
  if (pairingPollTimer) clearInterval(pairingPollTimer);
  pairingPollTimer = setInterval(async () => {
    try {
      const res = await fetch('/setup/pair/status');
      const data = await res.json();
      const status = document.getElementById('pairingStatus');
      const btn = document.getElementById('pairBtn');

      if (data.status === 'polling' && data.pairingCode) {
        const expires = data.expiresAt ? new Date(data.expiresAt) : null;
        const secsLeft = expires ? Math.max(0, Math.round((expires.getTime() - Date.now()) / 1000)) : '?';
        const mins = Math.floor(secsLeft / 60);
        const secs = secsLeft % 60;
        status.className = 'status status-info';
        status.innerHTML = 'Waiting for Twitch login&hellip; <span class="pairing-code">' + data.pairingCode + '</span><br>Expires in ' + mins + 'm ' + secs + 's';
        btn.style.display = 'none';
      } else if (data.status === 'complete') {
        clearInterval(pairingPollTimer);
        status.className = 'status status-ok';
        status.textContent = 'Paired! ForgetMeNot is starting...';
        btn.style.display = 'none';
      } else if (data.status === 'expired') {
        clearInterval(pairingPollTimer);
        status.className = 'status status-warn';
        status.textContent = 'Pairing expired. Try again.';
        btn.disabled = false;
        btn.style.display = '';
        btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 0L0 2.5V13.5H4V16L6.5 13.5H8.5L14 8V0H1.5ZM12.5 7.5L10 10H8L5.75 12.25V10H3V1.5H12.5V7.5Z"/><path d="M10.5 3.5H9V7.5H10.5V3.5Z"/><path d="M7.25 3.5H5.75V7.5H7.25V3.5Z"/></svg> Try Again';
      } else if (data.status === 'error') {
        clearInterval(pairingPollTimer);
        status.className = 'status status-err';
        status.textContent = 'Error: ' + (data.error || 'Unknown error');
        btn.disabled = false;
        btn.style.display = '';
        btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 0L0 2.5V13.5H4V16L6.5 13.5H8.5L14 8V0H1.5ZM12.5 7.5L10 10H8L5.75 12.25V10H3V1.5H12.5V7.5Z"/><path d="M10.5 3.5H9V7.5H10.5V3.5Z"/><path d="M7.25 3.5H5.75V7.5H7.25V3.5Z"/></svg> Try Again';
      }
    } catch { /* network error, keep polling */ }
  }, 1500);
}

function toggleAdvanced() {
  const el = document.getElementById('advancedContent');
  const btn = el.previousElementSibling;
  const isOpen = el.classList.toggle('open');
  btn.innerHTML = (isOpen ? '&#9660;' : '&#9654;') + ' Advanced / Manual Setup';
}

// ── AI setup: presets + preflight check ──
const PRESETS = {
  gemini: { baseUrl: '', model: '' },
  gemma: { baseUrl: 'http://localhost:11434', model: 'gemma4:12b' },
  qwen: { baseUrl: 'http://localhost:11434', model: 'qwen3:14b' },
};

function markPreset(id) {
  ['presetGemini', 'presetGemma', 'presetQwen'].forEach(function(pid) {
    document.getElementById(pid).classList.toggle('selected', pid === id);
  });
}

// One choice, one field group. pickPreset prefills the local fields from
// the preset; init calls it with keepValues so a saved config fills the
// page without being overwritten.
function pickPreset(choice, keepValues) {
  markPreset('preset' + choice.charAt(0).toUpperCase() + choice.slice(1));
  document.getElementById('llmGroupGemini').classList.toggle('open', choice === 'gemini');
  document.getElementById('llmGroupLocal').classList.toggle('open', choice !== 'gemini');
  if (!keepValues) {
    if (choice === 'gemini') {
      document.getElementById('llmBaseUrl').value = '';
      document.getElementById('llmLocalModel').value = '';
    } else {
      document.getElementById('llmBaseUrl').value = PRESETS[choice].baseUrl;
      document.getElementById('llmLocalModel').value = PRESETS[choice].model;
    }
    clearCheckStatus();
  }
}

// Initial selection mirrors the saved config: local target wins, family
// guessed from the model tag; otherwise cloud.
(function initAiChoice() {
  const baseUrl = document.getElementById('llmBaseUrl').value.trim();
  const model = document.getElementById('llmLocalModel').value.trim();
  if (baseUrl && model) {
    pickPreset(model.toLowerCase().startsWith('qwen') ? 'qwen' : 'gemma', true);
  } else {
    pickPreset('gemini', true);
  }
})();

function clearCheckStatus() {
  const el = document.getElementById('llmCheckStatus');
  el.className = '';
  el.textContent = '';
}

// Native folder picker — the exe shows the dialog, we just fill the field.
async function pickDataDir() {
  const btn = document.getElementById('dataDirBrowse');
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = '…';
  try {
    const res = await fetch('/setup/pick-folder', { method: 'POST' });
    const r = await res.json();
    if (r.path) document.getElementById('dataDir').value = r.path;
  } catch (err) {
    // Dialog failed to open — the field stays hand-editable.
  }
  btn.disabled = false;
  btn.textContent = 'Browse…';
}

async function checkLlm() {
  const btn = document.getElementById('checkBtn');
  const status = document.getElementById('llmCheckStatus');
  btn.disabled = true;
  btn.textContent = 'Checking...';
  status.className = 'status status-info';
  // Local model loads can take a minute on first pull — say so up front.
  status.textContent = 'Checking your AI setup... (first check after pulling a big model can take a minute)';
  try {
    const res = await fetch('/setup/llm-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: document.getElementById('llmApiKey').value,
        baseUrl: document.getElementById('llmBaseUrl').value,
        model: document.getElementById('llmLocalModel').value,
      }),
    });
    const r = await res.json();
    if (r.ok) {
      // The check may have adopted a same-family model already on the PC
      // (requested tag missing). Write it back so what was checked is
      // what gets saved.
      if (r.resolvedModel) document.getElementById('llmLocalModel').value = r.resolvedModel;
      status.className = 'status status-ok';
      status.textContent = 'Works. ' + r.detail;
    } else if (r.soft) {
      status.className = 'status status-warn';
      status.textContent = r.detail + ' ' + r.fixHint;
    } else {
      status.className = 'status status-err';
      status.textContent = r.detail + ' ' + r.fixHint;
    }
  } catch (err) {
    status.className = 'status status-err';
    status.textContent = 'Check failed: ' + err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Check';
  }
}

async function saveConfig() {
  const btn = document.getElementById('saveBtn');
  const status = document.getElementById('saveStatus');
  btn.disabled = true;
  btn.textContent = 'Saving...';

  try {
    const res = await fetch('/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dataDir: document.getElementById('dataDir').value,
        installationId: document.getElementById('installationId').value,
        installationSecret: document.getElementById('installationSecret').value,
        llmApiKey: document.getElementById('llmApiKey').value,
        llmBaseUrl: document.getElementById('llmBaseUrl').value,
        llmLocalModel: document.getElementById('llmLocalModel').value,
        authUrl: document.getElementById('authUrl').value,
        spotifyWid: document.getElementById('spotifyWid').value,
      }),
    });

    const data = await res.json();
    if (data.ok) {
      status.className = 'status status-ok';
      status.textContent = 'Saved! ForgetMeNot is starting...';
      btn.textContent = 'Saved';
    } else {
      const err = new Error(data.error || 'Save failed');
      err.fixHint = data.fixHint;
      throw err;
    }
  } catch (err) {
    status.className = 'status status-err';
    status.textContent = 'Error: ' + err.message + (err.fixHint ? ' — ' + err.fixHint : '');
    btn.disabled = false;
    btn.textContent = 'Save';
  }
}
</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** ⓘ tooltip after a field label — explanatory text lives behind the
 *  icon instead of a hint paragraph, so fields stand alone. Focusable
 *  for keyboard users; the tip is a child so the hover path from icon
 *  to tip never breaks. Text is trusted (authored here, not user input). */
function infoTip(html: string): string {
  return `<span class="info" tabindex="0" role="note" aria-label="${escapeHtml(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())}">i<span class="tip">${html}</span></span>`;
}
