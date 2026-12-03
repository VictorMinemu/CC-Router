// DOM and chart helpers for the status page. Text is always set with
// textContent: model names, paths and key names come from clients.
export const STATUS_CHARTS = String.raw`
var SVGNS = "http://www.w3.org/2000/svg";
function el(tag, props) {
  var node = document.createElement(tag);
  props = props || {};
  for (var k in props) {
    var v = props[k];
    if (v == null) continue;
    if (k === "text") node.textContent = v;
    else if (k === "class") node.className = v;
    else if (k === "style") node.setAttribute("style", v);
    else if (k.slice(0, 2) === "on") node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (var i = 2; i < arguments.length; i++) append(node, arguments[i]);
  return node;
}
function append(node, child) {
  if (child == null || child === false) return;
  if (Array.isArray(child)) { child.forEach(function (c) { append(node, c); }); return; }
  node.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
}
function sv(tag, attrs) {
  var node = document.createElementNS(SVGNS, tag);
  for (var k in attrs || {}) if (attrs[k] != null) node.setAttribute(k, attrs[k]);
  for (var i = 2; i < arguments.length; i++) append(node, arguments[i]);
  return node;
}
var nf = new Intl.NumberFormat(undefined);
var cf = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
function n(v) { return nf.format(Math.round(v || 0)); }
function c(v) { v = v || 0; return Math.abs(v) < 10000 ? nf.format(Math.round(v)) : cf.format(v); }
function pct(v, d) { return (v * 100).toFixed(d == null ? 1 : d).replace(/\.0$/, "") + "%"; }
function ms(v) { if (v == null) return "–"; return v < 1000 ? Math.round(v) + " ms" : (v / 1000).toFixed(v < 10000 ? 1 : 0) + " s"; }
function ago(ts, now) {
  var s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return s + "s ago"; if (s < 3600) return Math.round(s / 60) + "m ago";
  if (s < 86400) return Math.round(s / 3600) + "h ago"; return Math.round(s / 86400) + "d ago";
}
function dur(s) {
  if (s < 60) return Math.floor(s) + "s";
  var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  return d ? d + "d " + h + "h" : h ? h + "h " + m + "m" : m + "m";
}
function niceMax(v) {
  if (v <= 0) return 4;
  var magnitude = Math.pow(10, Math.floor(Math.log10(v)));
  var step = Math.max(1, magnitude / 2);
  return Math.ceil(v / (step * 4)) * (step * 4);
}

function makeTip(host) {
  var tip = el("div", { class: "tip", role: "status" });
  host.appendChild(tip);
  return {
    show: function (x, y, title, rows) {
      tip.textContent = "";
      tip.appendChild(el("div", null, el("b", { text: title })));
      rows.forEach(function (r) {
        tip.appendChild(el("div", { class: "row" }, r.color ? el("span", { class: "sw", style: "background:" + r.color }) : null, el("span", { text: r.label }), el("span", { class: "v", text: r.value })));
      });
      tip.classList.add("on");
      var w = tip.offsetWidth, hw = host.clientWidth;
      var left = Math.max(0, Math.min(x - w / 2, hw - w));
      tip.style.left = left + "px";
      tip.style.top = Math.max(0, y - tip.offsetHeight - 12) + "px";
    },
    hide: function () { tip.classList.remove("on"); },
  };
}

// Stacked columns. buckets: [{label, title, values: [..]}]; series: [{label, color}]
function columnChart(host, buckets, series, opts) {
  host.textContent = "";
  var W = host.clientWidth || 600, H = opts.height || 230, m = { t: 10, r: 4, b: 26, l: 44 };
  var iw = W - m.l - m.r, ih = H - m.t - m.b;
  var max = niceMax(Math.max(...buckets.map(function (b) { return b.values.reduce(function (a, v) { return a + v; }, 0); })));
  var y = function (v) { return m.t + ih - v / max * ih; };
  var svg = sv("svg", { width: W, height: H, role: "img", "aria-label": opts.aria });
  for (var i = 0; i <= 4; i++) {
    var tv = max / 4 * i, ty = y(tv);
    svg.appendChild(sv("line", { x1: m.l, x2: W - m.r, y1: ty, y2: ty, stroke: i ? "var(--grid)" : "var(--axis)", "stroke-width": 1, "shape-rendering": "crispEdges" }));
    svg.appendChild(sv("text", { x: m.l - 8, y: ty + 4, "text-anchor": "end" }, c(tv)));
  }
  var band = iw / buckets.length, bw = Math.max(1, Math.min(24, band * 0.7));
  var every = Math.max(1, Math.ceil(buckets.length / Math.max(2, Math.floor(iw / 64))));
  var hl = sv("rect", { y: m.t, height: ih, fill: "var(--hover)", opacity: 0, rx: 4 });
  svg.appendChild(hl);
  var tip = makeTip(host);
  buckets.forEach(function (b, i) {
    var x = m.l + i * band + (band - bw) / 2, base = y(0), top = base;
    var last = -1; b.values.forEach(function (v, j) { if (v > 0) last = j; });
    b.values.forEach(function (v, j) {
      if (v <= 0) return;
      var h = Math.max(1, base - y(v)), y0 = top - h;
      if (j === last) {
        var r = Math.min(4, bw / 2, h);
        svg.appendChild(sv("path", { fill: series[j].color, d: "M" + x + "," + top + "V" + (y0 + r) + "Q" + x + "," + y0 + " " + (x + r) + "," + y0 + "H" + (x + bw - r) + "Q" + (x + bw) + "," + y0 + " " + (x + bw) + "," + (y0 + r) + "V" + top + "Z" }));
      } else svg.appendChild(sv("rect", { x: x, y: y0, width: bw, height: h, fill: series[j].color }));
      top = y0;
    });
    if (i % every === 0) svg.appendChild(sv("text", { x: m.l + i * band + band / 2, y: H - 8, "text-anchor": "middle" }, b.label));
    var hit = sv("rect", { x: m.l + i * band, y: m.t, width: band, height: ih, fill: "transparent" });
    hit.addEventListener("mouseenter", function () {
      hl.setAttribute("x", m.l + i * band); hl.setAttribute("width", band); hl.setAttribute("opacity", 1);
      var rows = series.map(function (s, j) { return { color: s.color, label: s.label, value: n(b.values[j]) }; });
      tip.show(m.l + i * band + band / 2, top, b.title, rows);
    });
    svg.appendChild(hit);
  });
  svg.addEventListener("mouseleave", function () { hl.setAttribute("opacity", 0); tip.hide(); });
  host.appendChild(svg);
}

// Single-series area with crosshair.
function areaChart(host, buckets, opts) {
  host.textContent = "";
  var W = host.clientWidth || 600, H = opts.height || 200, m = { t: 10, r: 8, b: 26, l: 44 };
  var iw = W - m.l - m.r, ih = H - m.t - m.b, nb = buckets.length;
  var max = niceMax(Math.max.apply(null, buckets.map(function (b) { return b.value; }).concat([0])));
  var x = function (i) { return m.l + (nb <= 1 ? iw / 2 : i / (nb - 1) * iw); };
  var y = function (v) { return m.t + ih - v / max * ih; };
  var svg = sv("svg", { width: W, height: H, role: "img", "aria-label": opts.aria });
  for (var i = 0; i <= 4; i++) {
    var tv = max / 4 * i, ty = y(tv);
    svg.appendChild(sv("line", { x1: m.l, x2: W - m.r, y1: ty, y2: ty, stroke: i ? "var(--grid)" : "var(--axis)", "shape-rendering": "crispEdges" }));
    svg.appendChild(sv("text", { x: m.l - 8, y: ty + 4, "text-anchor": "end" }, c(tv)));
  }
  var every = Math.max(1, Math.ceil(nb / Math.max(2, Math.floor(iw / 64))));
  var line = "", area = "";
  buckets.forEach(function (b, i) {
    line += (i ? "L" : "M") + x(i).toFixed(1) + "," + y(b.value).toFixed(1);
    if (i % every === 0) svg.appendChild(sv("text", { x: x(i), y: H - 8, "text-anchor": "middle" }, b.label));
  });
  area = line + "L" + x(nb - 1) + "," + y(0) + "L" + x(0) + "," + y(0) + "Z";
  if (nb === 1) {
    svg.appendChild(sv("circle", { cx: x(0), cy: y(buckets[0].value), r: 4, fill: opts.color }));
  } else {
    svg.appendChild(sv("path", { d: area, fill: opts.color, opacity: 0.1 }));
    svg.appendChild(sv("path", { d: line, fill: "none", stroke: opts.color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
  }
  var cross = sv("line", { y1: m.t, y2: m.t + ih, stroke: "var(--axis)", opacity: 0 });
  var dot = sv("circle", { r: 4, fill: opts.color, stroke: "var(--surface)", "stroke-width": 2, opacity: 0 });
  svg.appendChild(cross); svg.appendChild(dot);
  var tip = makeTip(host);
  var overlay = sv("rect", { x: m.l, y: m.t, width: iw, height: ih, fill: "transparent" });
  overlay.addEventListener("mousemove", function (ev) {
    var r = svg.getBoundingClientRect(), px = ev.clientX - r.left;
    var i = Math.max(0, Math.min(nb - 1, Math.round((px - m.l) / iw * (nb - 1))));
    var b = buckets[i];
    cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("opacity", 1);
    dot.setAttribute("cx", x(i)); dot.setAttribute("cy", y(b.value)); dot.setAttribute("opacity", 1);
    tip.show(x(i), y(b.value), b.title, opts.rows(b));
  });
  overlay.addEventListener("mouseleave", function () { cross.setAttribute("opacity", 0); dot.setAttribute("opacity", 0); tip.hide(); });
  svg.appendChild(overlay);
  host.appendChild(svg);
}

// Weekday x hour grid on a one-hue sequential ramp.
function heatmap(host, cells, opts) {
  host.textContent = "";
  var W = host.clientWidth || 600, l = 34, t = 4, gap = 2;
  var cw = (W - l - gap * 23) / 24, ch = Math.max(14, Math.min(22, cw * 0.75)), H = t + 7 * (ch + gap) + 20;
  var max = 0; cells.forEach(function (r) { r.forEach(function (v) { if (v > max) max = v; }); });
  var svg = sv("svg", { width: W, height: H, role: "img", "aria-label": opts.aria });
  var tip = makeTip(host);
  var days = opts.days;
  cells.forEach(function (row, d) {
    var yy = t + d * (ch + gap);
    svg.appendChild(sv("text", { x: 0, y: yy + ch / 2 + 4 }, days[d]));
    row.forEach(function (v, h) {
      var level = v <= 0 ? 0 : Math.max(1, Math.ceil(Math.sqrt(v / max) * 6));
      var xx = l + h * (cw + gap);
      var rect = sv("rect", { x: xx, y: yy, width: cw, height: ch, rx: 3, fill: "var(--h" + level + ")" });
      rect.addEventListener("mouseenter", function () { tip.show(xx + cw / 2, yy, days[d] + " " + String(h).padStart(2, "0") + ":00 UTC", [{ label: "Requests", value: n(v) }]); rect.setAttribute("stroke", "var(--ink)"); });
      rect.addEventListener("mouseleave", function () { tip.hide(); rect.removeAttribute("stroke"); });
      svg.appendChild(rect);
    });
  });
  [0, 6, 12, 18, 23].forEach(function (h) { svg.appendChild(sv("text", { x: l + h * (cw + gap) + cw / 2, y: H - 4, "text-anchor": "middle" }, String(h).padStart(2, "0"))); });
  host.appendChild(svg);
}
`;
