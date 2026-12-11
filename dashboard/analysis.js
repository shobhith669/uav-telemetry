"use strict";

/* Black Box dashboard: the ANALYSIS tab.

   Shows what the backend works out beyond the raw sensors (docs/websocket-message.md, version 1.1):
     msg.traj      flight path in metres from home, height, speed, distance, a 10 s prediction
     msg.analysis  flight phase, anomaly score, battery estimate, return-home margin, health score
   plus /api/summary (max values and the event timeline), fetched every 2 s while this tab is open.

   Loaded before app.js. The helpers it uses from app.js ($, state, fmt, setText, paintTile, isLive)
   are only called later, once both files are loaded (the same way graphs.js does it). */

const Analysis = (() => {
  const MAX_SAMPLES = 20000;   // about 30 minutes at 10 per second
  const MAX_POINTS = 2000;     // never draw more points than this per line
  const REFRESH_MS = 250;
  const SUMMARY_MS = 2000;
  const C = { axis: "#8E99A8", grid: "#1D242C", line: "#232A33", path: "#9FB4C9", home: "#3DDC97", now: "#FF6A1F",
              pred: "#FFC233", impact: "#FF6B6B" };

  let samples = [];            // {t, e, n, u}: seconds, metres east, metres north, metres up (any can be null)
  let visible = false, dirty = true;
  let topChart = null, altChart = null;
  let summaryTimer = null, summary = null;

  // ---------- collecting ----------
  function add(msg) {
    const tr = msg.traj;
    if (!tr) return;
    const t = msg.t_ms / 1000;
    const lastT = samples.length ? samples[samples.length - 1].t : null;
    if (lastT !== null && t < lastT - 2) samples = [];          // the drone restarted: a new flight
    else if (lastT !== null && t <= lastT) return;              // history repeats what we already have
    samples.push({ t, e: tr.e_m, n: tr.n_m, u: tr.u_m });
    if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
    dirty = true;
  }
  function touch() { dirty = true; }

  // ---------- helpers ----------
  const mmss = (s) => (s === null || s === undefined || !Number.isFinite(s)) ? "--"
    : Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
  const stale = () => !state.connected ? { cls: "st-stale", tag: "OFFLINE" } : (state.linkDown ? { cls: "st-stale", tag: "NO DATA" } : null);
  function tile(id, status, val, unit, foot) {
    paintTile("an-t-" + id, "an-tag-" + id, stale() || status);
    setText("an-val-" + id, val);
    setText("an-unit-" + id, unit || "");
    setText("an-foot-" + id, foot);
  }
  const WAIT = { cls: "", tag: "WAIT" };

  // ---------- the six cards ----------
  function renderCards() {
    const m = state.last, a = m && m.analysis, tr = m && m.traj;
    if (!a || !tr) {
      for (const id of ["phase", "health", "anom", "batt", "home", "pred"]) tile(id, WAIT, "--", "", "WAITING FOR DATA");
      return;
    }
    // flight phase
    tile("phase", a.phase === "UNKNOWN" ? WAIT : { cls: "", tag: a.phase_since_s === null ? "NOW" : mmss(a.phase_since_s) },
         a.phase, "", "FROM HEIGHT, CLIMB RATE AND SPEED");

    // health score
    const h = a.health;
    tile("health", h.label === "POOR" ? { cls: "st-crit", tag: h.label } : h.label === "CHECK" ? { cls: "st-warn", tag: h.label } : { cls: "", tag: h.label },
         String(h.score), "/ 100", "FROM ALERTS AND ANOMALY LEVEL");

    // anomaly model
    const an = a.anomaly;
    if (an.status === "no_model") tile("anom", { cls: "", tag: "NO MODEL" }, "--", "", "TRAIN: python -m tools.train_anomaly");
    else if (an.status === "model_error") tile("anom", { cls: "st-warn", tag: "MODEL ERR" }, "--", "", "SEE THE BACKEND WINDOW");
    else if (an.score === null) tile("anom", { cls: "", tag: "WARMING UP" }, "--", "", "NEEDS 5 S OF DATA");
    else {
      const st = an.level === "ANOMALOUS" ? { cls: "st-crit", tag: "ANOMALOUS" } : an.level === "UNUSUAL" ? { cls: "st-warn", tag: "UNUSUAL" } : { cls: "", tag: "NORMAL" };
      const top = an.top && an.top[0] ? "TOP: " + an.top[0].feature + " " + fmt(an.top[0].z, 1, true) : "";
      tile("anom", st, fmt(an.score, 2), "(1.0 = LIMIT)", top);
    }

    // battery and return home
    const b = a.battery, r = a.rth;
    if (b.status === "flat") tile("batt", { cls: "", tag: "FLAT" }, "--", "", "NO CHANGE: SENSING OFF OR PLACEHOLDER");
    else if (b.status === "collecting") tile("batt", WAIT, "--", "", "NEEDS 20 S OF DATA");
    else if (b.status === "stable") tile("batt", { cls: "", tag: "STABLE" }, "--", "", "VOLTAGE NOT FALLING");
    else {
      const st = r.margin_s !== null && r.margin_s < 0 ? { cls: "st-crit", tag: "RETURN NOW" }
        : r.margin_s !== null && r.margin_s < 60 ? { cls: "st-warn", tag: "RETURN SOON" } : { cls: "", tag: "OK" };
      tile("batt", st, mmss(b.eta_warn_s), "TO LOW LIMIT",
           "CRIT IN " + mmss(b.eta_crit_s) + " · " + fmt(b.slope_v_per_min, 2, true) + " V/MIN · ROUGH");
    }

    // distance from home
    const q = tr.quality;
    tile("home", q === "gps" ? { cls: "", tag: "GPS" } : q === "predicted" ? { cls: "st-warn", tag: "PREDICTED" } : { cls: "st-stale", tag: "NO HOME" },
         fmt(tr.dist_home_m, 0), "m",
         "RETURN " + mmss(r.time_s) + (r.margin_s !== null ? " · MARGIN " + (r.margin_s < 0 ? "-" : "+") + mmss(Math.abs(r.margin_s)) : "") +
         (tr.pos_sigma_m !== null ? " · ±" + fmt(tr.pos_sigma_m, 0) + " M" : ""));

    // 10 s ahead / impact
    const p = tr.pred;
    if (!p) tile("pred", WAIT, "--", "", "NEEDS GPS AND HEIGHT");
    else if (p.impact) tile("pred", { cls: "st-warn", tag: "DESCENDING" }, fmt(p.impact.t_s, 0), "s TO GROUND",
                            "LANDS " + fmt(Math.hypot(p.impact.e_m, p.impact.n_m), 0) + " M FROM HOME");
    else tile("pred", { cls: "", tag: "10 S AHEAD" }, fmt(Math.hypot(p.e_m, p.n_m), 0), "m FROM HOME", "AT " + fmt(p.u_m, 0) + " M HEIGHT · STRAIGHT LINE");
  }

  // ---------- charts ----------
  function thin(arr) { const k = Math.max(1, Math.ceil(arr.length / MAX_POINTS)); return k === 1 ? arr : arr.filter((_, i) => i % k === 0 || i === arr.length - 1); }
  const base = () => ({ animation: false, backgroundColor: "transparent", textStyle: { color: C.axis } });

  // ECharts cannot colour a line by a third value, so the path is drawn as short pieces, each coloured by its height
  // (green = low, yellow, orange = highest so far). A piece starts on the last point of the one before, so there are no gaps.
  const RAMP = [[61, 220, 151], [255, 194, 51], [255, 106, 31]];
  function rampColour(f) {
    const x = Math.min(Math.max(f, 0), 1) * (RAMP.length - 1), i = Math.min(Math.floor(x), RAMP.length - 2), k = x - i;
    return "rgb(" + [0, 1, 2].map((c) => Math.round(RAMP[i][c] + (RAMP[i + 1][c] - RAMP[i][c]) * k)).join(",") + ")";
  }
  function heightSegments(pts, maxU) {
    const PIECE = Math.max(4, Math.ceil(pts.length / 120)), out = [];
    for (let a = 0; a < pts.length - 1; a += PIECE) {
      const part = pts.slice(a, Math.min(a + PIECE + 1, pts.length));
      const meanU = part.reduce((t, q) => t + (q.u || 0), 0) / part.length;
      out.push({ type: "line", showSymbol: false, silent: true, data: part.map((q) => [q.e, q.n]), lineStyle: { width: 2.5, color: rampColour(meanU / maxU) }, z: 2 });
    }
    return out;
  }

  function drawTop() {
    const pts = thin(samples.filter((s) => s.e !== null && s.n !== null));
    const m = state.last, tr = m && m.traj;
    const extra = [[0, 0]];
    if (tr && tr.pred) extra.push([tr.pred.e_m, tr.pred.n_m]);
    if (tr && tr.pred && tr.pred.impact) extra.push([tr.pred.impact.e_m, tr.pred.impact.n_m]);
    const all = pts.map((s) => [s.e, s.n]).concat(extra);
    const es = all.map((p) => p[0]), ns = all.map((p) => p[1]);
    const cE = (Math.max(...es) + Math.min(...es)) / 2, cN = (Math.max(...ns) + Math.min(...ns)) / 2;
    const w = Math.max(topChart.getWidth() - 70, 100), h = Math.max(topChart.getHeight() - 50, 100);
    // same metres-per-pixel on both axes, so a circle looks like a circle
    const mpp = Math.max((Math.max(...es) - Math.min(...es)) / w, (Math.max(...ns) - Math.min(...ns)) / h, 0.05) * 1.15;
    const maxU = Math.max(1, ...pts.map((s) => s.u || 0));
    const dot = (name, xy, color, size) => ({ name, type: "scatter", data: xy ? [xy] : [], symbolSize: size, itemStyle: { color }, z: 5 });
    topChart.setOption({
      ...base(), grid: { left: 52, right: 14, top: 14, bottom: 30 },
      xAxis: { type: "value", min: cE - mpp * w / 2, max: cE + mpp * w / 2, name: "EAST (m)", nameLocation: "middle", nameGap: 20, nameTextStyle: { color: C.axis, fontSize: 10 },
               axisLabel: { color: C.axis, fontSize: 10, formatter: (v) => String(Math.round(v)) }, axisLine: { lineStyle: { color: C.line } }, splitLine: { lineStyle: { color: C.grid } } },
      yAxis: { type: "value", min: cN - mpp * h / 2, max: cN + mpp * h / 2, name: "NORTH (m)", nameLocation: "middle", nameGap: 38, nameTextStyle: { color: C.axis, fontSize: 10 },
               axisLabel: { color: C.axis, fontSize: 10, formatter: (v) => String(Math.round(v)) }, axisLine: { lineStyle: { color: C.line } }, splitLine: { lineStyle: { color: C.grid } } },
      series: [
        ...heightSegments(pts, maxU),
        dot("home", [0, 0], C.home, 11),
        dot("now", pts.length ? [pts[pts.length - 1].e, pts[pts.length - 1].n] : null, C.now, 12),
        dot("in 10 s", tr && tr.pred ? [tr.pred.e_m, tr.pred.n_m] : null, C.pred, 9),
        dot("impact", tr && tr.pred && tr.pred.impact ? [tr.pred.impact.e_m, tr.pred.impact.n_m] : null, C.impact, 11),
      ],
    }, true);
  }

  function drawAlt() {
    const pts = thin(samples.filter((s) => s.u !== null));
    altChart.setOption({
      ...base(), grid: { left: 52, right: 14, top: 14, bottom: 30 },
      xAxis: { type: "value", name: "FLIGHT TIME (s)", nameLocation: "middle", nameGap: 20, nameTextStyle: { color: C.axis, fontSize: 10 }, scale: true,
               axisLabel: { color: C.axis, fontSize: 10 }, axisLine: { lineStyle: { color: C.line } }, splitLine: { lineStyle: { color: C.grid } } },
      yAxis: { type: "value", name: "HEIGHT (m)", nameLocation: "middle", nameGap: 38, nameTextStyle: { color: C.axis, fontSize: 10 }, min: (v) => Math.min(0, Math.floor(v.min)),
               axisLabel: { color: C.axis, fontSize: 10 }, axisLine: { lineStyle: { color: C.line } }, splitLine: { lineStyle: { color: C.grid } } },
      series: [{ type: "line", showSymbol: false, data: pts.map((s) => [s.t, s.u]), lineStyle: { color: C.path, width: 2 }, areaStyle: { color: "rgba(159,180,201,.12)" } }],
    }, true);
  }

  // ---------- summary and events ----------
  function renderSummary() {
    const box = $("an-summary"), list = $("an-events");
    if (!summary) { box.textContent = "WAITING FOR THE BACKEND"; return; }
    const s = summary;
    const rows = [
      ["FLIGHT TIME", s.flight_time_s === null ? "--" : mmss(s.flight_time_s)],
      ["MAX HEIGHT", fmt(s.max_alt_m, 1) + " m"], ["MAX GROUND SPEED", fmt(s.max_gs_mps, 1) + " m/s"],
      ["MAX G-FORCE", fmt(s.max_g, 2) + " g"], ["MAX TILT", fmt(s.max_tilt_deg, 0) + "°"],
      ["DISTANCE FLOWN", fmt(s.dist_flown_m, 0) + " m"], ["FARTHEST FROM HOME", fmt(s.max_dist_home_m, 0) + " m"],
      ["LOWEST BATTERY", fmt(s.min_vbat_v, 2) + " V"], ["ANOMALY MODEL", String(s.model_status).toUpperCase().replace("_", " ")],
    ];
    box.replaceChildren(...rows.map(([k, v]) => {
      const d = document.createElement("div"); d.className = "an-row";
      const a = document.createElement("span"); a.className = "k"; a.textContent = k;
      const b = document.createElement("span"); b.className = "v mono"; b.textContent = v;
      d.append(a, b); return d;
    }));
    const ev = (s.events || []).slice(-14).reverse();
    list.replaceChildren(...(ev.length ? ev : [{ t_ms: null, kind: "", text: "NO EVENTS YET" }]).map((e) => {
      const li = document.createElement("li"); li.className = "an-ev " + e.kind;
      li.textContent = (e.t_ms === null ? "" : "T+" + mmss(e.t_ms / 1000) + "  ") + e.text;
      return li;
    }));
  }
  function fetchSummary() {
    fetch("/api/summary").then((r) => r.json()).then((s) => { summary = s; if (visible) renderSummary(); }).catch(() => {});
  }

  // ---------- show / hide / redraw ----------
  function draw() {
    if (!visible || !dirty) return;
    dirty = false;
    renderCards();
    if (topChart) drawTop();
    if (altChart) drawAlt();
  }
  function show() {
    visible = true; dirty = true;
    if (!topChart) { topChart = echarts.init($("an-top")); altChart = echarts.init($("an-alt")); }
    topChart.resize(); altChart.resize();
    fetchSummary(); renderSummary();
    clearInterval(summaryTimer); summaryTimer = setInterval(fetchSummary, SUMMARY_MS);
    draw();
  }
  function hide() { visible = false; clearInterval(summaryTimer); }
  setInterval(draw, REFRESH_MS);
  window.addEventListener("resize", () => { if (visible && topChart) { topChart.resize(); altChart.resize(); dirty = true; } });
  return { add, touch, show, hide };
})();
