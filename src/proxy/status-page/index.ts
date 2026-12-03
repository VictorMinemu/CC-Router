import { STATUS_APP } from "./app.js";
import { STATUS_CHARTS } from "./charts.js";
import { STATUS_SECTIONS } from "./sections.js";
import { STATUS_STYLE } from "./style.js";

export const STATUS_SCRIPT = `"use strict";\n${STATUS_CHARTS}\n${STATUS_SECTIONS}\n${STATUS_APP}`;

export const STATUS_LOGIN_SCRIPT = String.raw`
"use strict";
async function openDashboard() {
  const url = new URL(location.href);
  const token = new URLSearchParams(url.hash.slice(1)).get("token");
  url.hash = "";
  url.pathname = url.pathname.replace(/\/cc-router\/status\/?$/i, "/cc-router/status");
  history.replaceState(null, "", url);
  if (!token) return;
  const message = document.getElementById("login-message");
  message.textContent = "Opening your dashboard…";
  try {
    const response = await fetch(url.pathname + "/session", {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      headers: { "x-cc-router-status-token": token },
      signal: AbortSignal.timeout(12000),
    });
    if (response.ok) {
      location.reload();
      return;
    }
    message.textContent = response.status === 401
      ? "This link is no longer valid. On the server, run cc-router status --web for the current link."
      : "Could not open the dashboard. Try the link again.";
  } catch {
    message.textContent = "Could not reach the router. Try the link again.";
  }
}
window.addEventListener("hashchange", openDashboard);
openDashboard();
`;

function page(content: string, script: string, headerControls = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>API status · CC-Router</title>
  <style>${STATUS_STYLE}</style>
</head>
<body>
  <div class="wrap">
    <header class="top">
      <div class="brand">
        <span class="logo" aria-hidden="true">CC</span>
        <div><div class="sub">CC-Router</div><h1>API status</h1></div>
      </div>
      ${headerControls}
    </header>
    <main>
      ${content}
      <noscript>Enable JavaScript to view router status.</noscript>
    </main>
  </div>
  <script>${script}</script>
</body>
</html>`;
}

export const STATUS_LOGIN_HTML = page(`
      <section class="card gate" aria-labelledby="gate-title">
        <h2 id="gate-title">Open dashboard</h2>
        <p id="login-message" role="status">Use the access link printed when CC-Router starts or run <code>cc-router status --web</code> on the server.</p>
      </section>
`, STATUS_LOGIN_SCRIPT);

export const STATUS_PAGE_HTML = page(`
      <div id="notice" class="banner" role="status" hidden></div>
      <p id="loading" class="skeleton" role="status">Loading router status…</p>
      <div id="dashboard" hidden>
        <div class="toolbar">
          <div id="ranges" class="seg" role="group" aria-label="Usage period">
            <button type="button" data-range="24h" aria-pressed="true">24 hours</button>
            <button type="button" data-range="7d" aria-pressed="false">7 days</button>
            <button type="button" data-range="30d" aria-pressed="false">30 days</button>
            <button type="button" data-range="all" aria-pressed="false">All time</button>
          </div>
          <div class="toolbar-meta">
            <span id="updated" class="note"></span>
            <button id="refresh" class="iconbtn" type="button">Refresh</button>
          </div>
        </div>
        <div id="kpis" class="kpis"></div>
        <div id="usage" class="grid">
          <section class="card c8" aria-labelledby="traffic-title">
            <div class="hd">
              <h2 id="traffic-title">Traffic</h2><span id="granularity" class="hint"></span>
              <div class="right seg" role="group" aria-label="Traffic metric">
                <button id="requests" type="button" aria-pressed="true">Requests</button>
                <button id="tokens" type="button" aria-pressed="false">Tokens</button>
              </div>
            </div>
            <div id="traffic-legend" class="legend"></div>
            <div id="traffic" class="chart"></div>
          </section>
          <section class="card c4" aria-labelledby="mix-title">
            <div class="hd"><h2 id="mix-title">Token breakdown</h2></div>
            <div id="mix"></div>
            <div id="api-key-telemetry" class="api-telemetry"></div>
          </section>
          <section class="card c8" aria-labelledby="activity-title">
            <div class="hd">
              <h2 id="activity-title">Weekly activity</h2><span class="hint">Last 28 days · UTC</span>
              <div id="heat-legend" class="right heat-legend" aria-label="Fewer to more requests"></div>
            </div>
            <div id="activity" class="chart"></div>
          </section>
          <section class="card c4" aria-labelledby="models-title">
            <div class="hd"><h2 id="models-title">Top models</h2><span class="hint">Requests</span></div>
            <div id="models"></div>
          </section>
          <section class="card c12" aria-labelledby="accounts-title">
            <div class="hd"><h2 id="accounts-title">Accounts</h2><span id="account-summary" class="hint"></span></div>
            <div id="accounts" class="accounts"></div>
          </section>
          <section class="card c6" data-history aria-labelledby="keys-title">
            <div class="hd"><h2 id="keys-title">Top API keys</h2><span class="hint">Requests</span></div>
            <div id="keys"></div>
          </section>
          <section class="card c6" data-history aria-labelledby="endpoints-title">
            <div class="hd"><h2 id="endpoints-title">Top endpoints</h2><span class="hint">Retained requests</span></div>
            <div id="endpoints"></div>
          </section>
          <section class="card c12" data-history aria-labelledby="recent-title">
            <div class="hd"><h2 id="recent-title">Recent requests</h2><span class="hint">Latest 30 in range · UTC</span></div>
            <div id="recent"></div>
          </section>
        </div>
        <footer>
          <span id="version"></span>
          <span id="history"></span>
          <button id="lock" type="button">Sign out</button>
        </footer>
      </div>
      <button id="retry" class="iconbtn" type="button" hidden>Retry</button>
`, STATUS_SCRIPT, `
      <span id="health" class="pill" hidden></span>
      <button id="theme" class="iconbtn" type="button">Theme: system</button>
`);
