// Styles for the /cc-router/status page. Colors follow a validated chart palette;
// dark values are chosen steps, not an inversion.
export const STATUS_STYLE = String.raw`
:root {
  color-scheme: light;
  --page: #f6f6f5; --surface: #ffffff; --surface-2: #f1f1f0; --ink: #191919; --ink-2: #5f5f5f; --ink-3: #666666;
  --grid: #ececec; --axis: #c2c2c2; --border: rgba(11,11,11,0.09); --hover: rgba(11,11,11,0.04);
  --s1: #257de0; --s2: #f47230; --s3: #00b894; --s4: #f2a600;
  --good: #0aac23; --warn: #fbb315; --serious: #f18a59; --crit: #dc3c3d; --good-ink: #006c10;
  --h0: #eef0f2; --h1: #cce3fd; --h2: #9dc8f7; --h3: #6aabf1; --h4: #338ced; --h5: #2370cd; --h6: #0f4a96;
  --shadow: 0 1px 2px rgba(0,0,0,0.04), 0 4px 16px rgba(0,0,0,0.04);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --page: #0b0b0b; --surface: #161616; --surface-2: #1f1f1f; --ink: #efefef; --ink-2: #a5a5a5; --ink-3: #929292;
    --grid: #262626; --axis: #474747; --border: rgba(255,255,255,0.08); --hover: rgba(255,255,255,0.04);
    --s1: #338ced; --s2: #e76624; --s3: #00a888; --s4: #d28e05; --good-ink: #53c556;
    --h0: #1e1f21; --h1: #0e3d7e; --h2: #1757ac; --h3: #1b64be; --h4: #257de0; --h5: #519ced; --h6: #9dc8f7;
    --shadow: none;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --page: #0b0b0b; --surface: #161616; --surface-2: #1f1f1f; --ink: #efefef; --ink-2: #a5a5a5; --ink-3: #929292;
  --grid: #262626; --axis: #474747; --border: rgba(255,255,255,0.08); --hover: rgba(255,255,255,0.04);
  --s1: #338ced; --s2: #e76624; --s3: #00a888; --s4: #d28e05; --good-ink: #53c556;
  --h0: #1e1f21; --h1: #0e3d7e; --h2: #1757ac; --h3: #1b64be; --h4: #257de0; --h5: #519ced; --h6: #9dc8f7;
  --shadow: none;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { margin: 0; }
body {
  background: var(--page); color: var(--ink);
  font: 14px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.wrap { max-width: 1280px; margin: 0 auto; padding: 28px 20px 48px; }
header.top { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; margin-bottom: 18px; }
.brand { display: flex; align-items: center; gap: 10px; margin-right: auto; }
.logo { width: 40px; height: 40px; border-radius: 10px; background: var(--ink); color: var(--page); display: grid; place-items: center; font-weight: 700; font-size: 13px; letter-spacing: -0.02em; }
.brand h1 { font-size: 25px; line-height: 1.1; margin: 0; letter-spacing: -0.035em; }
.brand .sub { color: var(--ink-2); font-size: 12.5px; }
.pill { display: inline-flex; align-items: center; gap: 7px; padding: 5px 11px 5px 9px; border-radius: 999px; background: var(--surface); border: 1px solid var(--border); font-weight: 600; font-size: 12.5px; }
.dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--ink-3); }
.dot.good { background: var(--good); } .dot.warn { background: var(--warn); } .dot.serious { background: var(--serious); } .dot.crit { background: var(--crit); }
.live .dot { animation: pulse 2.4s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { box-shadow: 0 0 0 0 rgba(10,172,35,0.35); } 50% { box-shadow: 0 0 0 5px rgba(10,172,35,0); } }
button, .seg button { font: inherit; color: inherit; }
.iconbtn { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; height: 30px; min-width: 30px; padding: 0 9px; cursor: pointer; color: var(--ink-2); }
.iconbtn:hover { color: var(--ink); }
.iconbtn[aria-busy="true"] { opacity: 0.6; }
.toolbar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
.seg { display: inline-flex; background: var(--surface); border: 1px solid var(--border); border-radius: 9px; padding: 3px; gap: 2px; }
.seg button { border: 0; background: transparent; padding: 5px 13px; border-radius: 6px; cursor: pointer; color: var(--ink-2); font-weight: 500; }
.seg button[aria-pressed="true"] { background: var(--ink); color: var(--page); }
.seg button:not([aria-pressed="true"]):hover { background: var(--hover); color: var(--ink); }
.toolbar-meta { display: flex; gap: 12px; align-items: center; margin-left: auto; }
.toolbar .note { color: var(--ink-3); font-size: 12.5px; }
.grid { display: grid; gap: 14px; grid-template-columns: repeat(12, minmax(0, 1fr)); }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px; box-shadow: var(--shadow); position: relative; min-width: 0; }
.c12 { grid-column: span 12; } .c8 { grid-column: span 8; } .c6 { grid-column: span 6; } .c4 { grid-column: span 4; }
@media (max-width: 980px) { .c8, .c6, .c4 { grid-column: span 12; } }
.card h2 { font-size: 15px; font-weight: 650; margin: 0; letter-spacing: -0.01em; }
.card .hd { display: flex; align-items: baseline; gap: 10px; margin-bottom: 12px; flex-wrap: wrap; }
.card .hd .hint { color: var(--ink-3); font-size: 12px; }
.card .hd .right { margin-left: auto; display: flex; gap: 12px; align-items: center; }
.card .hd .right.heat-legend { gap: 4px; }
#traffic-legend { margin: 0 0 10px; }
.legend { display: flex; gap: 14px; flex-wrap: wrap; color: var(--ink-2); font-size: 12px; }
.legend span { display: inline-flex; align-items: center; gap: 6px; }
.sw { width: 10px; height: 10px; border-radius: 3px; display: inline-block; flex: none; }
.kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 14px; margin-bottom: 14px; }
@media (max-width: 980px) { .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.kpi .label { color: var(--ink-2); font-size: 12.5px; }
.kpi .value { font-size: 28px; font-weight: 650; letter-spacing: -0.02em; margin: 4px 0 2px; }
.kpi .foot { color: var(--ink-2); font-size: 12px; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.chart { position: relative; width: 100%; }
.chart svg { display: block; overflow: visible; }
.chart text { fill: var(--ink-2); font-size: 11px; font-variant-numeric: tabular-nums; }
.tip { position: absolute; pointer-events: none; background: var(--ink); color: var(--page); border-radius: 8px; padding: 8px 10px; font-size: 12px; line-height: 1.5; white-space: nowrap; z-index: 5; opacity: 0; transform: translateY(4px); transition: opacity .12s, transform .12s; box-shadow: 0 6px 20px rgba(0,0,0,0.18); }
.tip.on { opacity: 1; transform: none; }
.tip b { font-weight: 600; }
.tip .row { display: flex; align-items: center; gap: 7px; }
.tip .row .v { margin-left: auto; padding-left: 14px; font-variant-numeric: tabular-nums; font-weight: 600; }
.empty { color: var(--ink-3); font-size: 13px; padding: 28px 0; text-align: center; }
.bars { display: grid; gap: 12px; }
.bar-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 5px 12px; align-items: center; }
.bar-row .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bar-row .track { grid-column: span 2; height: 5px; background: var(--surface-2); border-radius: 3px; overflow: hidden; }
.bar-row .fill { height: 100%; background: var(--s1); border-radius: inherit; min-width: 2px; }
.bar-row .val { text-align: right; font-variant-numeric: tabular-nums; color: var(--ink); white-space: nowrap; }
.mix { display: flex; height: 14px; gap: 2px; margin: 4px 0 14px; }
.mix div { border-radius: 3px; min-width: 0; }
.mix-legend { display: grid; gap: 8px; }
.mix-legend .r { display: grid; grid-template-columns: 14px 1fr auto 52px; gap: 8px; align-items: center; font-variant-numeric: tabular-nums; }
.mix-legend .r .pct { color: var(--ink-3); text-align: right; }
.big-stat { display: flex; align-items: baseline; gap: 8px; margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--grid); }
.big-stat .n { font-size: 24px; font-weight: 650; letter-spacing: -0.02em; }
.big-stat .t { color: var(--ink-2); font-size: 12.5px; }
.api-telemetry { border-top: 1px solid var(--grid); margin-top: 14px; padding-top: 10px; }
.api-telemetry h3 { margin: 0 0 7px; font-size: 12px; font-weight: 600; }
.api-telemetry-values { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
.api-telemetry-values strong { display: block; font-size: 17px; font-variant-numeric: tabular-nums; }
.api-telemetry-values > div > span { color: var(--ink-2); font-size: 12px; }
.api-telemetry p { margin: 6px 0 0; }
.accounts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 275px), 1fr)); gap: 12px; }
.acct { border: 1px solid var(--border); border-radius: 10px; padding: 14px; background: var(--surface); }
.acct .t { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
.acct .t .id { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tag { font-size: 11px; color: var(--ink-2); border: 1px solid var(--border); border-radius: 5px; padding: 1px 6px; white-space: nowrap; max-width: 50%; overflow: hidden; text-overflow: ellipsis; }
.acct .t .tag { margin-left: auto; }
.acct .st { display: flex; align-items: center; gap: 6px; color: var(--ink-2); font-size: 12px; margin-bottom: 12px; }
.acct .nums { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 12px; }
.acct .nums .n { font-size: 17px; font-weight: 650; font-variant-numeric: tabular-nums; }
.acct .nums .l { font-size: 11.5px; color: var(--ink-3); }
.meter { margin-top: 9px; }
.meter .ml { display: flex; font-size: 12px; color: var(--ink-2); margin-bottom: 4px; gap: 6px; }
.meter .ml .p { margin-left: auto; color: var(--ink); font-variant-numeric: tabular-nums; font-weight: 600; }
.meter .mt { height: 6px; background: var(--surface-2); border-radius: 3px; position: relative; }
.meter .mf { height: 100%; border-radius: 3px; background: var(--s1); }
.meter .mf.warn { background: var(--warn); } .meter .mf.crit { background: var(--crit); }
.meter .cap { position: absolute; top: -3px; width: 2px; height: 12px; background: var(--ink-2); border-radius: 1px; }
.muted { color: var(--ink-3); font-size: 12px; }
.reading { margin: 10px 0 0; }
.table-wrap { overflow-x: auto; margin: 0 -18px; padding: 0 18px; }
table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
th { text-align: left; color: var(--ink-3); font-weight: 500; padding: 0 10px 8px 0; white-space: nowrap; border-bottom: 1px solid var(--grid); }
td { padding: 8px 10px 8px 0; border-bottom: 1px solid var(--grid); white-space: nowrap; font-variant-numeric: tabular-nums; }
tr:last-child td { border-bottom: 0; }
td.num, th.num { text-align: right; }
td .cell { max-width: 220px; overflow: hidden; text-overflow: ellipsis; display: block; }
.code { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; }
.heat-legend { display: flex; align-items: center; gap: 3px; color: var(--ink-3); font-size: 11.5px; }
.heat-legend i { width: 11px; height: 11px; border-radius: 3px; display: inline-block; }
.banner { background: var(--surface); border: 1px solid var(--border); border-left: 3px solid var(--warn); border-radius: 10px; padding: 12px 14px; margin-bottom: 14px; color: var(--ink-2); }
footer { color: var(--ink-3); font-size: 12px; margin-top: 22px; display: flex; gap: 14px; flex-wrap: wrap; }
footer button { background: none; border: 0; padding: 0; color: var(--ink-2); cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.gate { max-width: 420px; margin: 12vh auto 0; }
.gate h2 { font-size: 17px; margin: 0 0 6px; }
.gate p { color: var(--ink-2); margin: 0; }
.skeleton { color: var(--ink-3); padding: 60px 0; text-align: center; }
:focus-visible { outline: 2px solid var(--s1); outline-offset: 2px; }
@media (max-width: 540px) {
  .wrap { padding: 16px 12px 32px; }
  .seg button { padding-inline: 8px; }
  .card { padding: 14px 12px; }
  .card .hd { gap: 6px 8px; }
  .table-wrap { margin-inline: -12px; padding-inline: 12px; }
  .toolbar-meta { margin-left: 0; }
  .heat-legend i { width: 7px; height: 9px; }
}
@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
`;
