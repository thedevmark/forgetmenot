/**
 * Live context endpoints (loopback only; the health server already enforces
 * a loopback Host and a trusted Origin for mutations).
 *
 *   POST /context/speech       { text, source? }            — one finalized mic line
 *   POST /context/now-playing  { isPlaying, title?, artist? } — manual track override
 *   GET  /context/live                                       — current speech tail + track
 */

import http from "node:http";
import {
  addSpeechLine,
  clearSpeechBuffer,
  getNowPlayingState,
  getRecentSpeechEntries,
  setManualNowPlaying,
} from "../runtime/liveContext.js";

const MAX_BODY_BYTES = 8_192;

function json(res: http.ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null);
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

export function handleContextRequest(req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean {
  if (url.pathname === "/mic" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderMicPage());
    return true;
  }

  if (!url.pathname.startsWith("/context/")) return false;

  if (url.pathname === "/context/live" && req.method === "GET") {
    json(res, { speech: getRecentSpeechEntries(), nowPlaying: getNowPlayingState() });
    return true;
  }

  if (url.pathname === "/context/speech" && req.method === "POST") {
    void readJson(req).then((body) => {
      if (body?.clear === true) {
        clearSpeechBuffer();
        return json(res, { ok: true, speech: [] });
      }
      const text = typeof body?.text === "string" ? body.text : "";
      const source = typeof body?.source === "string" ? body.source.slice(0, 32) : "mic";
      const entry = addSpeechLine(text, source);
      if (!entry) return json(res, { ok: false, error: "empty_or_invalid" }, 400);
      json(res, { ok: true });
    });
    return true;
  }

  if (url.pathname === "/context/now-playing" && req.method === "POST") {
    void readJson(req).then((body) => {
      if (!body) return json(res, { ok: false, error: "invalid_json" }, 400);
      const state = setManualNowPlaying({
        isPlaying: body.isPlaying === true,
        title: typeof body.title === "string" ? body.title : undefined,
        artist: typeof body.artist === "string" ? body.artist : undefined,
      });
      json(res, { ok: true, nowPlaying: state });
    });
    return true;
  }

  json(res, { error: "not_found" }, 404);
  return true;
}

function renderMicPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ForgetMeNot — Live Mic &amp; Decision Feed</title>
<style>
  :root{
    --bg:#09090b;--panel:#0f0f11;--subtle:#18181b;--border:#232329;--border-hi:#3f3f46;
    --text:#e4e4e7;--strong:#fafafa;--muted:#a1a1aa;--dim:#71717a;
    --accent:#7aa2f7;--ok:#22c55e;--warn:#f59e0b;--err:#ef4444;
  }
  *{margin:0;padding:0;box-sizing:border-box}
  body{
    font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;
    background:var(--bg);color:var(--text);padding:24px;line-height:1.45;
  }
  .top{max-width:1080px;margin:0 auto 16px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
  .wrap{max-width:1080px;margin:0 auto;display:grid;grid-template-columns:340px 1fr;gap:16px}
  @media (max-width:860px){.wrap{grid-template-columns:1fr}}
  h1{font-size:18px;font-weight:700;color:var(--strong)}
  .nav a{color:var(--accent);font-size:12px;text-decoration:none;margin-left:14px}
  .nav a:hover{text-decoration:underline}
  .card{background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:18px;margin-bottom:16px}
  .card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px}
  .title{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.08em;color:var(--dim)}
  .badge{display:inline-flex;align-items:center;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:600;background:var(--subtle);color:var(--muted);border:1px solid var(--border)}
  .badge.live{border-color:rgba(34,197,94,.45);color:#86efac}
  .badge.warn{border-color:rgba(245,158,11,.45);color:#fcd34d}
  .btn{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 14px;font-size:13px;font-weight:600;border-radius:9px;cursor:pointer;border:1px solid var(--border-hi);background:var(--subtle);color:var(--strong);font-family:inherit}
  .btn:hover{border-color:#71717a}
  .btn.active{background:rgba(34,197,94,.16);border-color:rgba(34,197,94,.5);color:#bbf7d0}
  .btn.sm{height:30px;padding:0 10px;font-size:12px}
  .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  input{width:100%;height:36px;padding:0 11px;font-size:13px;border-radius:9px;background:var(--subtle);border:1px solid var(--border);color:var(--strong);outline:none;font-family:inherit}
  input:focus{border-color:var(--border-hi)}
  .interim{margin-top:10px;min-height:36px;padding:8px 10px;border-radius:8px;background:var(--subtle);border:1px dashed var(--border);color:var(--muted);font-size:12px}
  .list{list-style:none;margin-top:10px;display:flex;flex-direction:column;gap:6px}
  .speech-item{font-size:12px;padding:7px 9px;border-radius:8px;background:var(--subtle);border:1px solid var(--border);display:flex;justify-content:space-between;gap:8px}
  .speech-item time{color:var(--dim);font-size:11px;white-space:nowrap}
  .reply{padding:12px 14px;border-radius:10px;background:var(--subtle);border:1px solid var(--border);margin-bottom:10px}
  .reply-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:6px;font-size:11px;color:var(--dim)}
  .reply-trigger{font-size:12px;color:var(--muted);margin-bottom:4px}
  .reply-text{font-size:14px;color:var(--strong);font-weight:500}
  .reply-raw{margin-top:6px;padding:6px 8px;border-radius:6px;background:rgba(245,158,11,.08);border:1px solid rgba(245,158,11,.25);font-size:12px;color:#fcd34d}
  .pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:10px;font-weight:600;background:#1f2430;color:#c7d2fe;border:1px solid #2e3547}
  .pill.scrub{background:rgba(245,158,11,.12);color:#fcd34d;border-color:rgba(245,158,11,.35)}
  .pill.drop{background:rgba(239,68,68,.12);color:#fca5a5;border-color:rgba(239,68,68,.35)}
  .empty{font-size:12px;color:var(--dim);padding:6px 0}
  .np-track{font-size:13px;color:var(--strong);font-weight:600}
  .np-artist{font-size:12px;color:var(--muted)}
</style>
</head>
<body>
  <div class="top">
    <h1>ForgetMeNot · Live Mic &amp; Decision Feed</h1>
    <div class="nav"><a href="/">Status</a><a href="/setup">Setup</a></div>
  </div>
  <div class="wrap">
    <div>
      <div class="card">
        <div class="card-head">
          <span class="title">Broadcaster Mic Tail (90s)</span>
          <span id="micBadge" class="badge">off</span>
        </div>
        <div class="row">
          <button id="micBtn" class="btn" type="button">Start listening</button>
          <button id="clearSpeechBtn" class="btn sm" type="button">Clear</button>
        </div>
        <div id="interim" class="interim">Mic is off. Click Start listening to send spoken context.</div>
        <form id="manualSpeechForm" class="row" style="margin-top:10px">
          <input id="manualSpeech" placeholder="Send a test spoken line…" autocomplete="off" style="flex:1">
          <button class="btn sm" type="submit">Send</button>
        </form>
        <ul id="speechList" class="list"></ul>
      </div>
      <div class="card">
        <div class="card-head">
          <span class="title">Now Playing</span>
          <span id="npSource" class="badge">none</span>
        </div>
        <div id="npView" class="empty">No active track. Set your Spotify wid in /setup or set a track below.</div>
        <form id="npForm" style="margin-top:10px;display:flex;flex-direction:column;gap:8px">
          <input id="npTitle" placeholder="Track title" autocomplete="off">
          <input id="npArtist" placeholder="Artist" autocomplete="off">
          <div class="row">
            <button class="btn sm" type="submit">Set track</button>
            <button id="npClearBtn" class="btn sm" type="button">Clear</button>
          </div>
        </form>
      </div>
    </div>
    <div>
      <div class="card">
        <div class="card-head">
          <span class="title">Live Reply &amp; Scrub Feed</span>
          <span id="feedStatus" class="badge">polling</span>
        </div>
        <div id="replyFeed" class="empty">Loading recent replies…</div>
      </div>
      <div class="card">
        <div class="card-head">
          <span class="title">Recent Autonomous [SKIP] Decisions</span>
        </div>
        <div id="skipFeed" class="empty">None yet.</div>
      </div>
    </div>
  </div>
<script>
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = null;
let listening = false;
const micBtn = document.getElementById('micBtn');
const micBadge = document.getElementById('micBadge');
const interimEl = document.getElementById('interim');

function setMicUi(active, label) {
  micBtn.classList.toggle('active', active);
  micBtn.textContent = active ? 'Stop listening' : 'Start listening';
  micBadge.className = active ? 'badge live' : 'badge';
  micBadge.textContent = label || (active ? 'listening' : 'off');
}

async function postSpeech(text, source) {
  if (!text || !text.trim()) return;
  await fetch('/context/speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: text.trim(), source: source || 'mic' }),
  });
  refreshLive();
}

function startMic() {
  if (!SpeechRec) {
    interimEl.textContent = 'Web Speech API is unavailable in this browser. Open in Chrome or Edge, or POST to /context/speech.';
    setMicUi(false, 'unsupported');
    return;
  }
  listening = true;
  recognition = new SpeechRec();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = navigator.language || 'en-US';
  recognition.onstart = () => { setMicUi(true, 'listening'); interimEl.textContent = 'Listening…'; };
  recognition.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const res = event.results[i];
      const text = res[0] ? res[0].transcript : '';
      if (res.isFinal) void postSpeech(text, 'browser_mic');
      else interim += text;
    }
    if (interim.trim()) interimEl.textContent = interim.trim();
  };
  recognition.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      listening = false;
      setMicUi(false, 'blocked');
      interimEl.textContent = 'Microphone permission denied.';
    }
  };
  recognition.onend = () => {
    if (listening) setTimeout(() => { if (listening) { try { recognition.start(); } catch {} } }, 350);
    else setMicUi(false, 'off');
  };
  try { recognition.start(); } catch {}
}

function stopMic() {
  listening = false;
  if (recognition) { try { recognition.stop(); } catch {} recognition = null; }
  setMicUi(false, 'off');
  interimEl.textContent = 'Mic paused.';
}

micBtn.onclick = () => { if (listening) stopMic(); else startMic(); };

document.getElementById('clearSpeechBtn').onclick = async () => {
  await fetch('/context/speech', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clear: true }) });
  refreshLive();
};

document.getElementById('manualSpeechForm').onsubmit = async (e) => {
  e.preventDefault();
  const input = document.getElementById('manualSpeech');
  await postSpeech(input.value, 'manual');
  input.value = '';
};

document.getElementById('npForm').onsubmit = async (e) => {
  e.preventDefault();
  const title = document.getElementById('npTitle').value.trim();
  const artist = document.getElementById('npArtist').value.trim();
  if (!title) return;
  await fetch('/context/now-playing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isPlaying: true, title, artist }) });
  refreshLive();
};

document.getElementById('npClearBtn').onclick = async () => {
  await fetch('/context/now-playing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isPlaying: false }) });
  refreshLive();
};

function esc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

async function refreshLive() {
  try {
    const r = await fetch('/context/live');
    if (!r.ok) return;
    const data = await r.json();
    const entries = (data.speech || []).slice().reverse();
    document.getElementById('speechList').innerHTML = entries.length
      ? entries.map((e) => '<li class="speech-item"><span>' + esc(e.text) + '</span><time>' + new Date(e.at).toLocaleTimeString() + '</time></li>').join('')
      : '<li class="empty">No recent spoken lines in the 90s buffer.</li>';

    const np = data.nowPlaying;
    const npView = document.getElementById('npView');
    const npSource = document.getElementById('npSource');
    if (np && np.isPlaying && np.title) {
      npSource.className = 'badge live';
      npSource.textContent = np.source || 'live';
      npView.innerHTML = '<div class="np-track">' + esc(np.title) + '</div>' + (np.artist ? '<div class="np-artist">' + esc(np.artist) + '</div>' : '');
    } else {
      npSource.className = 'badge';
      npSource.textContent = 'none';
      npView.innerHTML = '<div class="empty">No active track. Set your Spotify wid in /setup or set a track below.</div>';
    }
  } catch {}
}

async function refreshFeed() {
  try {
    const [repRes, skipRes] = await Promise.all([
      fetch('/review/replies?limit=15'),
      fetch('/review/actions?filter=reply_skipped&limit=10'),
    ]);
    if (repRes.ok) {
      const { replies } = await repRes.json();
      const el = document.getElementById('replyFeed');
      if (!replies || !replies.length) {
        el.innerHTML = '<div class="empty">No replies recorded yet.</div>';
      } else {
        el.innerHTML = replies.map((row) => {
          let u = {};
          try { u = JSON.parse(row.token_usage_json || '{}'); } catch {}
          const c = u.finalCounts || {};
          const pills = [
            '<span class="pill">' + esc(row.trigger_type || 'reply') + '</span>',
            '<span class="pill">' + esc(row.model_name || '?') + '</span>',
          ];
          if (u.estInput) pills.push('<span class="pill">' + u.estInput + ' tok</span>');
          pills.push('<span class="pill">chat:' + (c.recentChat ?? '?') + ' ep:' + (c.recentEpisodes ?? '?') + ' lore:' + (c.viewerLore ?? '?') + ' jokes:' + (c.runningJokes ?? 0) + '</span>');
          if (u.speechLines) pills.push('<span class="pill">mic:' + u.speechLines + '</span>');
          if (u.nowPlaying) pills.push('<span class="pill">np:' + esc(u.nowPlaying.slice(0, 28)) + '</span>');
          (u.overridesFired || []).forEach((o) => pills.push('<span class="pill">ovr:' + esc(o) + '</span>'));
          (u.filtersFired || []).forEach((f) => pills.push('<span class="pill scrub">scrub:' + esc(f) + '</span>'));
          (u.sectionsDropped || []).forEach((d) => pills.push('<span class="pill drop">drop:' + esc(d) + '</span>'));
          return '<div class="reply">'
            + '<div class="reply-meta"><span>' + esc(row.occurred_at) + '</span>' + pills.join('') + '</div>'
            + (u.triggerMessage ? '<div class="reply-trigger">@' + esc(u.targetLogin || 'viewer') + ': ' + esc(u.triggerMessage) + '</div>' : '')
            + '<div class="reply-text">' + esc(row.reply_text) + '</div>'
            + (u.rawReplyBeforeScrub ? '<div class="reply-raw">Before scrub: ' + esc(u.rawReplyBeforeScrub) + '</div>' : '')
            + '</div>';
        }).join('');
      }
      document.getElementById('feedStatus').className = 'badge live';
      document.getElementById('feedStatus').textContent = 'live';
    }
    if (skipRes.ok) {
      const { actions } = await skipRes.json();
      const el = document.getElementById('skipFeed');
      el.innerHTML = actions && actions.length
        ? actions.map((a) => '<div class="speech-item"><span><strong>@' + esc(a.target_login || 'viewer') + '</strong> · ' + esc((a.reason || '').replace(/^autonomous_skip:\\s*/, '')) + '</span><time>' + esc(a.occurred_at) + '</time></div>').join('')
        : '<div class="empty">No autonomous [SKIP] events yet.</div>';
    }
  } catch {
    document.getElementById('feedStatus').className = 'badge warn';
    document.getElementById('feedStatus').textContent = 'offline';
  }
}

refreshLive();
refreshFeed();
setInterval(refreshLive, 3000);
setInterval(refreshFeed, 3000);
</script>
</body>
</html>`;
}
