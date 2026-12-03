// View helpers for the dashboard's inline browser script.
export const STATUS_SECTIONS = String.raw`
const HOUR = 3600000;
const DAY = 24 * HOUR;
const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
const fullDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });
const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function byId(id) { return document.getElementById(id); }
function empty(message) { return el("p", { class: "empty", text: message }); }
function swatch(color) { return el("i", { class: "sw", style: "background:" + color, "aria-hidden": "true" }); }
function amount(value) { return el("span", { text: c(value), title: n(value) }); }

function periodBuckets(usage, range) {
  const start = range === "all" ? usage.firstEventAt ?? usage.until : usage.since;
  const daysPerBucket = Math.max(1, Math.ceil((usage.until - start) / DAY / 100));
  const step = range === "24h" ? HOUR : daysPerBucket * DAY;
  const first = Math.floor(start / step) * step;
  const buckets = [];

  for (let time = first; time < usage.until; time += step) {
    const day = dateFormat.format(time);
    const label = step === HOUR ? timeFormat.format(time) : day;
    const title = step === HOUR
      ? fullDateFormat.format(time) + ", " + label + " UTC"
      : daysPerBucket === 1 ? fullDateFormat.format(time) : fullDateFormat.format(time) + " to " + fullDateFormat.format(Math.min(time + step, usage.until) - 1);
    buckets.push({ label, title, values: [0, 0], value: 0 });
  }

  for (const [time, requests, errors, tokens] of usage.hourly) {
    const bucket = buckets[Math.floor((time - first) / step)];
    if (!bucket) continue;
    bucket.values[0] += requests - errors;
    bucket.values[1] += errors;
    bucket.value += tokens;
  }

  return { buckets, label: step === HOUR ? "Hourly" : daysPerBucket === 1 ? "Daily" : "Every " + daysPerBucket + " days" };
}

function renderTraffic(usage, range, metric) {
  const host = byId("traffic");
  const { buckets, label } = periodBuckets(usage, range);
  byId("granularity").textContent = label + " · UTC";
  const counts = [{ label: "Without errors", color: "var(--s1)" }, { label: "Errors", color: "var(--crit)" }];
  const series = metric === "requests" ? counts : [{ label: "Tokens", color: "var(--s1)" }];
  byId("traffic-legend").replaceChildren(...series.map(item =>
    el("span", null, swatch(item.color), item.label)));
  if (!usage.totals.requests || !buckets.length) {
    host.replaceChildren(empty("No requests in this period"));
    return;
  }
  if (metric === "requests") {
    columnChart(host, buckets, counts, { aria: label + " request volume, " + n(usage.totals.requests) + " total" });
  } else {
    areaChart(host, buckets, {
      height: 230, color: series[0].color,
      aria: label + " token usage, " + n(usage.totals.tokens) + " total",
      rows: bucket => [{ label: "Tokens", value: n(bucket.value) }],
    });
  }
}

function renderActivity(activity) {
  const host = byId("activity");
  byId("heat-legend").replaceChildren("Fewer", ...Array.from({ length: 7 }, (_, i) =>
    el("i", { style: "background:var(--h" + i + ")", "aria-hidden": "true" })), "More");
  if (!activity.length) {
    host.replaceChildren(empty("No activity in the last 28 days"));
    return;
  }
  const cells = weekdays.map(() => Array(24).fill(0));
  for (const [time, requests] of activity) {
    const date = new Date(time);
    cells[(date.getUTCDay() + 6) % 7][date.getUTCHours()] += requests;
  }
  heatmap(host, cells, { days: weekdays, aria: "Requests by weekday and UTC hour over the last 28 days" });
}

function comparison(value, previous) {
  if (previous == null) return "Selected period";
  return (value > previous ? "+" : "") + n(value - previous) + " vs previous period";
}

function kpi(label, value, note) {
  return el("div", { class: "card kpi" },
    el("div", { class: "label", text: label }),
    el("div", { class: "value" }, value),
    el("div", { class: "foot", text: note }));
}

function renderSummary(live, usage) {
  const { totals, previous } = usage ?? {};
  const healthy = live.accounts.filter(account => account.healthy).length;
  byId("kpis").replaceChildren(
    kpi("Requests", totals ? amount(totals.requests) : "–", totals ? comparison(totals.requests, previous?.requests) : "History unavailable"),
    kpi("Tokens", totals ? amount(totals.tokens) : "–", totals ? comparison(totals.tokens, previous?.tokens) : "History unavailable"),
    kpi("Error rate", totals?.requests ? pct(totals.errors / totals.requests) : "–", totals ? n(totals.errors) + " failed requests" : "History unavailable"),
    kpi("p95 latency", ms(totals?.p95Ms), "Successful retained requests"),
    kpi("Healthy accounts", healthy + " / " + live.accounts.length, "Uptime " + dur(live.uptime)));
}

function renderMix(usage) {
  const { totals } = usage;
  const rows = [
    ["Input", totals.inputTokens, "var(--s1)"],
    ["Output", totals.outputTokens, "var(--s2)"],
    ["Cache read", totals.cacheReadTokens, "var(--s3)"],
    ["Cache write", totals.cacheCreationTokens, "var(--s4)"],
  ];
  const sum = rows.reduce((acc, row) => acc + row[1], 0);
  const host = byId("mix");
  if (!sum) {
    host.replaceChildren(empty("No token breakdown for this period"));
    return;
  }

  const segments = rows.filter(([, value]) => value > 0).map(([, value, color]) =>
    el("div", { style: "flex:" + value + " 1 0;background:" + color }));
  const legend = rows.map(([label, value, color]) =>
    el("div", { class: "r" }, swatch(color), label, amount(value), el("span", { class: "pct", text: pct(value / sum) })));
  const cacheable = totals.inputTokens + totals.cacheCreationTokens + totals.cacheReadTokens;
  host.replaceChildren(
    el("div", { class: "mix", "aria-hidden": "true" }, segments),
    el("div", { class: "mix-legend" }, legend),
    cacheable ? el("div", { class: "big-stat" }, el("span", { class: "n", text: pct(totals.cacheReadTokens / cacheable) }),
      el("span", { class: "t", text: "of input served from cache" })) : null
  );
}

function renderApiKeyTelemetry({ requests, tokens, outputTokensPerSecond }) {
  const rate = outputTokensPerSecond === null
    ? "–" : new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(outputTokensPerSecond);
  byId("api-key-telemetry").replaceChildren(
    el("h3", { text: "API key activity" }),
    el("div", { class: "api-telemetry-values" },
      el("div", null, el("strong", null, amount(tokens)), el("span", { text: "Tokens" })),
      el("div", null, el("strong", { text: rate }), el("span", { text: "Output tokens/s" }))),
    el("p", { class: "muted", text: n(requests) + " recorded requests" }));
}

function renderRanking(id, rows) {
  const host = byId(id);
  if (!rows.length) {
    host.replaceChildren(empty("No requests in this period"));
    return;
  }
  const max = rows[0].requests;
  host.replaceChildren(el("div", { class: "bars" }, rows.slice(0, 8).map(row => {
    const name = row.name || row.id;
    return el("div", { class: "bar-row" },
      el("span", { class: "name", text: name, title: name }),
      el("span", { class: "val" }, amount(row.requests)),
      el("div", { class: "track", "aria-hidden": "true" }, el("div", { class: "fill", style: "width:" + (row.requests / max * 100) + "%" })));
  })));
}

function accountState(account) {
  if (!account.enabled) return ["Disabled", ""];
  if (account.needsLogin) return ["Sign-in required", "crit"];
  if (!account.healthy) return ["Unavailable", "crit"];
  if (account.busy) return ["Busy", "warn"];
  return ["Healthy", "good"];
}

function meter(label, used, resetSeconds, now, cap) {
  const reset = resetSeconds * 1000;
  const expired = reset > 0 && reset <= now;
  const value = Math.max(0, Math.min(100, used));
  const title = expired ? "Awaiting next reading" : reset ? "Resets in " + dur(Math.ceil((reset - now) / 1000)) : "Reset time unavailable";
  return el("div", { class: "meter", title },
    el("div", { class: "ml" },
      el("span", { text: label }),
      cap < 100 ? el("span", { class: "muted", text: "Cap " + cap + "%" }) : null,
      el("span", { class: "p", text: expired ? "Awaiting update" : pct(value / 100) })),
    expired ? null : el("div", {
      class: "mt", role: "meter", "aria-label": label,
      "aria-valuenow": value, "aria-valuemin": 0, "aria-valuemax": 100,
    }, el("div", {
      class: "mf" + (value >= cap ? " crit" : value >= 80 ? " warn" : ""),
      style: "width:" + value + "%",
    }), cap < 100 ? el("div", { class: "cap", style: "left:" + cap + "%" }) : null));
}

function windowLabel(minutes) {
  if (minutes % 1440 === 0) return (minutes / 1440) + "-day window";
  if (minutes % 60 === 0) return (minutes / 60) + "-hour window";
  return minutes + "-minute window";
}

function accountUsage(account, now) {
  const openAI = account.provider === "openai_subscription";
  if (openAI && account.usageLimits) {
    const { primary, secondary, lastUpdated } = account.usageLimits;
    return [
      ...[primary, secondary].filter(Boolean).map(window =>
        meter(windowLabel(window.windowMinutes), window.usedPercent, window.resetAt, now, 100)),
      el("p", { class: "muted reading", text: "Provider reading " + ago(lastUpdated, now) }),
    ];
  }
  const limits = account.rateLimits;
  if (!openAI && limits?.lastUpdated) {
    const windows = [
      ["5-hour window", limits.fiveHourUtil, limits.fiveHourReset, account.sessionLimitPercent ?? 100],
      ["7-day window", limits.sevenDayUtil, limits.sevenDayReset, account.weeklyLimitPercent ?? 100],
    ].filter(([, used, reset]) => reset > 0 || used > 0);
    if (windows.length) return [
      ...windows.map(([label, used, reset, cap]) => meter(label, used * 100, reset, now, cap)),
      el("p", { class: "muted reading", text: "Provider reading " + ago(limits.lastUpdated, now) }),
    ];
  }
  return el("p", { class: "muted reading", text: "No subscription usage reported yet" });
}

function renderAccounts(accounts, usage, now) {
  const byAccount = new Map(usage?.accounts.map(row => [row.id, row]));
  const healthy = accounts.filter(account => account.healthy).length;
  byId("account-summary").textContent = healthy + " of " + accounts.length + " healthy";
  const accountCards = accounts.map(account => {
    const [state, color] = accountState(account);
    const row = byAccount.get(account.id);
    const provider = account.provider === "openai_subscription" ? "Codex" : "Claude";
    const plan = account.usageLimits?.plan || account.rateLimits?.plan;
    const stat = (label, value) => el("div", null,
      el("div", { class: "n" }, amount(value)), el("div", { class: "l", text: label }));
    return el("article", { class: "acct" },
      el("div", { class: "t" }, el("span", { class: "id", text: account.id, title: account.id }),
        el("span", { class: "tag", text: plan ? provider + " / " + plan : provider })),
      el("div", { class: "st" }, el("span", { class: "dot " + color, "aria-hidden": "true" }), state),
      usage ? el("div", { class: "nums" },
        stat("Requests", row?.requests ?? 0), stat("Tokens", row?.tokens ?? 0), stat("Errors", row?.errors ?? 0)) : null,
      accountUsage(account, now));
  });
  byId("accounts").replaceChildren(...(accounts.length ? accountCards : [empty("No accounts configured")]));
}

function renderRecent(recent) {
  const host = byId("recent");
  if (!recent.length) {
    host.replaceChildren(empty("No retained requests in this period"));
    return;
  }
  const cols = ["Time", "Endpoint", "Model", "Account", "API key", "Status", "Tokens", "Duration"];
  const cell = value => el("td", null, el("span", { class: "cell", text: value || "–", title: value }));
  const rows = recent.map(row =>
    el("tr", null, cell(dateFormat.format(row.ts) + " " + timeFormat.format(row.ts)), cell(row.path),
      cell(row.model), cell(row.accountId), cell(row.keyName),
      el("td", null, el("span", { class: "code", title: row.error },
        el("i", { class: "dot " + (row.statusCode >= 400 ? "crit" : "good"), "aria-hidden": "true" }), row.statusCode)),
      el("td", { class: "num" }, amount(row.tokens)), el("td", { class: "num", text: ms(row.durationMs) })));
  host.replaceChildren(el("div", { class: "table-wrap", tabindex: "0", role: "region", "aria-label": "Recent request details" },
    el("table", null,
      el("thead", null, el("tr", null, cols.map((name, i) => el("th", { scope: "col", class: i >= 6 ? "num" : null, text: name })))),
      el("tbody", null, rows))));
}
`;
