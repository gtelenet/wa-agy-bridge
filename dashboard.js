import http from "node:http";
import QRCode from "qrcode";

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>WhatsApp ↔ Ai Bondu Bridge v2.0</title>
  <style>
    :root {
      --bg: #0b1020;
      --panel: #131b31;
      --border: #243154;
      --text: #e6ecff;
      --muted: #8fa1cc;
      --accent: #4f8cff;
      --ok: #2dd4bf;
      --warn: #fbbf24;
      --err: #f87171;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      padding: 24px;
    }
    .wrap { max-width: 960px; margin: 0 auto; display: grid; gap: 18px; }
    header {
      display: flex; align-items: center; justify-content: space-between;
      background: var(--panel); border: 1px solid var(--border);
      padding: 16px 20px; border-radius: 14px;
    }
    h1 { font-size: 1.2rem; margin: 0; display: flex; align-items: center; gap: 10px; }
    .badge {
      padding: 5px 12px; border-radius: 999px; font-size: 0.82rem; font-weight: 600;
      background: #1e293b; border: 1px solid var(--border);
    }
    .badge.connected { color: var(--ok); border-color: rgba(45,212,191,.4); }
    .badge.awaiting_qr, .badge.reconnecting, .badge.connecting { color: var(--warn); border-color: rgba(251,191,36,.4); }
    .badge.logged_out { color: var(--err); border-color: rgba(248,113,113,.4); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; }
    .card {
      background: var(--panel); border: 1px solid var(--border);
      border-radius: 14px; padding: 16px 18px;
    }
    .card h2 { margin: 0 0 12px; font-size: 0.92rem; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); }
    .kv { display: grid; gap: 8px; font-size: 0.9rem; }
    .kv div { display: flex; justify-content: space-between; gap: 12px; border-bottom: 1px solid rgba(255,255,255,.05); padding-bottom: 6px; }
    .kv span:first-child { color: var(--muted); }
    .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 0.83rem; word-break: break-all; }
    #qrBox { text-align: center; display: none; }
    #qrImg { background: #fff; padding: 10px; border-radius: 12px; max-width: 260px; }
    .logs {
      max-height: 280px; overflow-y: auto; display: grid; gap: 6px;
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 0.81rem;
    }
    .log-row { padding: 6px 8px; border-radius: 6px; background: rgba(0,0,0,.22); }
    .log-row.error { color: var(--err); }
    .log-row.warn { color: var(--warn); }
    .empty { color: var(--muted); font-size: 0.9rem; font-style: italic; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>🤖 WhatsApp ↔ Ai Bondu Bridge <span class="mono" style="color:var(--muted)">v2.0</span></h1>
      <span id="connBadge" class="badge">Loading...</span>
    </header>

    <div id="qrBox" class="card">
      <h2>Scan QR Code in WhatsApp → Linked Devices</h2>
      <img id="qrImg" alt="WhatsApp QR" />
      <p id="pairCode" class="mono" style="margin-top:10px;color:var(--warn)"></p>
    </div>

    <div class="grid">
      <div class="card">
        <h2>Bridge Runtime</h2>
        <div class="kv" id="runtimeKv"></div>
      </div>
      <div class="card">
        <h2>Active Tasks & Queue</h2>
        <div id="activeBox" class="empty">Idle — waiting for WhatsApp prompts</div>
      </div>
    </div>

    <div class="card">
      <h2>Saved Chat Sessions</h2>
      <div id="sessionsBox" class="empty">No sessions yet</div>
    </div>

    <div class="card">
      <h2>Live Event Log</h2>
      <div id="logsBox" class="logs"></div>
    </div>
  </div>

  <script>
    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    async function refresh() {
      try {
        const res = await fetch('/api/status');
        const data = await res.json();
        const badge = document.getElementById('connBadge');
        badge.className = 'badge ' + data.connection;
        badge.textContent = data.connection === 'connected'
          ? 'Connected (' + (data.accountNumber || '') + ')'
          : data.connection.replace('_', ' ').toUpperCase();

        const qrBox = document.getElementById('qrBox');
        if (data.qrDataUrl) {
          qrBox.style.display = 'block';
          document.getElementById('qrImg').src = data.qrDataUrl;
        } else {
          qrBox.style.display = 'none';
        }
        document.getElementById('pairCode').textContent = data.pairingCode ? 'Pairing Code: ' + data.pairingCode : '';

        document.getElementById('runtimeKv').innerHTML = [
          ['Account', esc(data.accountNumber || 'Not linked')],
          ['CLI Binary', '<span class="mono">' + esc(data.agyBin) + '</span>'],
          ['Default Workspace', '<span class="mono">' + esc(data.defaultWorkspace) + '</span>'],
          ['Started', new Date(data.startedAt).toLocaleTimeString()],
        ].map(([k, v]) => '<div><span>' + k + '</span><span>' + v + '</span></div>').join('');

        const activeBox = document.getElementById('activeBox');
        if (data.activeRuns && data.activeRuns.length) {
          activeBox.className = 'kv';
          activeBox.innerHTML = data.activeRuns.map(r =>
            '<div><span>' + esc(r.lastActivity) + ' (' + r.elapsedSec + 's, ' + r.toolCount + ' tools)</span>' +
            '<span class="mono">' + esc(r.promptPreview) + '</span></div>'
          ).join('');
        } else {
          activeBox.className = 'empty';
          activeBox.textContent = 'Idle — waiting for WhatsApp prompts';
        }

        const sEntries = Object.entries(data.sessions || {});
        const sBox = document.getElementById('sessionsBox');
        if (sEntries.length) {
          sBox.className = 'kv';
          sBox.innerHTML = sEntries.map(([jid, s]) =>
            '<div><span class="mono">' + esc(jid) + '</span>' +
            '<span class="mono">mode=' + esc(s.mode) + ' | model=' + esc(s.model || 'default') +
            ' | conv=' + esc((s.conversationId || 'new').slice(0, 8)) + '</span></div>'
          ).join('');
        }

        document.getElementById('logsBox').innerHTML = (data.logs || []).map(l =>
          '<div class="log-row ' + esc(l.level) + '">[' + esc(l.time.slice(11, 19)) + '] ' + esc(l.message) + '</div>'
        ).join('');
      } catch {}
    }
    refresh();
    setInterval(refresh, 2000);
  </script>
</body>
</html>`;

export function startDashboardServer({ port, host = "127.0.0.1", password = "", getSnapshot }) {
  let cachedQrRaw = null;
  let cachedQrDataUrl = null;

  function checkBasicAuth(req, res) {
    if (!password) return true;
    const header = req.headers.authorization || "";
    if (header.startsWith("Basic ")) {
      const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
      const colonIdx = decoded.indexOf(":");
      const suppliedPass = colonIdx !== -1 ? decoded.slice(colonIdx + 1) : decoded;
      if (suppliedPass === password) return true;
    }
    res.writeHead(401, {
      "WWW-Authenticate": 'Basic realm="Antigravity WhatsApp Bridge"',
      "Content-Type": "text/plain; charset=utf-8",
    });
    res.end("Authentication required (enter any username and your DASHBOARD_PASSWORD).");
    return false;
  }

  const server = http.createServer(async (req, res) => {
    // Public healthcheck endpoint for cloud keep-alive monitors (UptimeRobot / cron-job.org / Render / HF)
    if (req.url === "/healthz") {
      const snap = getSnapshot();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, connection: snap.connection, uptime: process.uptime() }));
      return;
    }

    if (!checkBasicAuth(req, res)) return;

    if (req.url === "/api/status") {
      const snap = getSnapshot();
      if (snap.qrText && snap.qrText !== cachedQrRaw) {
        try {
          cachedQrDataUrl = await QRCode.toDataURL(snap.qrText, { width: 260, margin: 2 });
          cachedQrRaw = snap.qrText;
        } catch {
          cachedQrDataUrl = null;
        }
      } else if (!snap.qrText) {
        cachedQrRaw = null;
        cachedQrDataUrl = null;
      }

      const payload = { ...snap, qrText: undefined, qrDataUrl: cachedQrDataUrl };
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(DASHBOARD_HTML);
  });

  server.on("error", (err) => {
    console.warn(`⚠️ Dashboard port ${port} unavailable (${err.message}) — continuing without web dashboard.`);
  });

  server.listen(port, host);
  return server;
}
