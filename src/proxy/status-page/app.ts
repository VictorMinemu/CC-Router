// Uses the browser's HttpOnly dashboard session for same-origin requests.
export const STATUS_APP = String.raw`
const dashboard = byId("dashboard");
const notice = byId("notice");
const health = byId("health");
let range = "24h";
let renderedRange = "24h";
let metric = "requests";
let report = null;
let pending = null;
let theme = "system";

function setTheme(value) {
  theme = value;
  document.documentElement.dataset.theme = value;
  byId("theme").textContent = "Theme: " + value;
}

try {
  const saved = localStorage.getItem("cc-router-status-theme");
  if (saved === "dark" || saved === "light") setTheme(saved);
} catch {}

byId("theme").addEventListener("click", () => {
  setTheme({ system: "light", light: "dark", dark: "system" }[theme]);
  try { localStorage.setItem("cc-router-status-theme", theme); } catch {}
});

const pageUrl = new URL(location.href);
pageUrl.hash = "";
function clearLinkFragment() {
  if (location.hash) history.replaceState(null, "", pageUrl);
}
clearLinkFragment();
window.addEventListener("hashchange", clearLinkFragment);
const sessionUrl = pageUrl.pathname.replace(/\/$/, "") + "/session";
const statsUrl = new URL(pageUrl);
statsUrl.pathname = statsUrl.pathname.replace(/\/status\/?$/i, "/stats");
statsUrl.hash = "";

function showNotice(message) {
  notice.textContent = message;
  notice.hidden = !message;
}

function renderReport(data) {
  const { live, usage, generatedAt } = data;
  dashboard.hidden = false;
  health.hidden = false;
  health.classList.toggle("live", live.status === "ok");
  health.replaceChildren(el("i", { class: "dot " + (live.status === "ok" ? "good" : "warn"), "aria-hidden": "true" }),
    live.status === "ok" ? "Operational" : "Degraded");
  byId("version").textContent = "CC-Router " + live.version + " · " + live.mode;
  byId("updated").textContent = "Updated " + timeFormat.format(generatedAt) + " UTC";
  byId("history").textContent = usage?.firstEventAt != null
    ? n(usage.allTime.requests) + " requests recorded since " + fullDateFormat.format(usage.firstEventAt)
    : "";

  for (const button of byId("ranges").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.range === renderedRange));
    button.disabled = !usage;
  }
  renderSummary(live, usage);
  renderAccounts(live.accounts, usage, generatedAt);
  for (const section of byId("usage").children) {
    section.hidden = !usage && section.getAttribute("aria-labelledby") !== "accounts-title";
  }
  if (!usage) {
    showNotice("Usage history is unavailable. Live account status is shown below.");
    return;
  }
  showNotice(usage.detailRequests < usage.totals.requests
    ? "Detailed metrics cover retained requests. Traffic totals include the full period."
    : "");
  renderMix(usage);
  renderApiKeyTelemetry(usage.apiKeyTelemetry);
  renderRanking("models", usage.models);
  renderRanking("keys", usage.keys);
  renderRanking("endpoints", usage.endpoints);
  renderRecent(usage.recent);
  redrawCharts();
}

function redrawCharts() {
  if (!report?.usage || dashboard.hidden) return;
  renderTraffic(report.usage, renderedRange, metric);
  renderActivity(report.usage.activity);
}

let chartWidth = 0;
const chartsObserver = new ResizeObserver(() => {
  const nextWidth = byId("traffic").clientWidth;
  if (nextWidth && nextWidth !== chartWidth) {
    chartWidth = nextWidth;
    redrawCharts();
  }
});
chartsObserver.observe(byId("traffic"));

async function load() {
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  const requestedRange = range;
  const timeout = setTimeout(() => controller.abort(), 12000);
  statsUrl.search = new URLSearchParams({ range: requestedRange }).toString();
  byId("retry").hidden = true;
  byId("refresh").setAttribute("aria-busy", "true");
  try {
    const response = await fetch(statsUrl, {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      signal: controller.signal,
    });
    if (pending !== controller) return;
    if (response.status === 401 || response.status === 403) {
      location.reload();
      return;
    }
    if (!response.ok) throw new Error("Status request failed");
    const data = await response.json();
    if (pending !== controller) return;
    if (!data?.live || !Array.isArray(data.live.accounts)) throw new Error("Invalid status response");
    report = data;
    renderedRange = requestedRange;
    renderReport(data);
  } catch {
    if (pending !== controller) return;
    showNotice(report ? "Could not refresh. Showing the last successful update." : "Could not load router status.");
    byId("retry").hidden = false;
  } finally {
    clearTimeout(timeout);
    if (pending === controller) {
      pending = null;
      byId("refresh").removeAttribute("aria-busy");
      byId("loading").hidden = true;
    }
  }
}

byId("lock").addEventListener("click", async () => {
  try {
    const response = await fetch(sessionUrl, {
      method: "DELETE",
      credentials: "same-origin",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error("Sign-out failed");
    location.reload();
  } catch {
    showNotice("Could not sign out. Try again.");
  }
});

byId("ranges").addEventListener("click", event => {
  const nextRange = event.target.dataset.range;
  if (!nextRange || (nextRange === range && pending)) return;
  range = nextRange;
  load();
});

for (const value of ["requests", "tokens"]) {
  byId(value).addEventListener("click", () => {
    metric = value;
    byId("requests").setAttribute("aria-pressed", String(metric === "requests"));
    byId("tokens").setAttribute("aria-pressed", String(metric === "tokens"));
    if (report?.usage) renderTraffic(report.usage, renderedRange, metric);
  });
}

byId("refresh").addEventListener("click", load);
byId("retry").addEventListener("click", load);
function refreshWhenVisible() {
  if (!document.hidden && !pending) load();
}
document.addEventListener("visibilitychange", refreshWhenVisible);
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
setInterval(refreshWhenVisible, 30000);
load();
`;
