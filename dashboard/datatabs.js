"use strict";

/* Black Box dashboard, Step 6e: the RAW DATA, TRAJECTORY and LIMITS tabs.

   Like graphs.js and map.js, each tab is a small module with the same four functions that app.js calls:
     add(msg)  every telemetry message (also the old ones in the `history` message when the page opens)
     touch()   the page has been redrawn: show the newest values (the tab only paints itself while it is open)
     show()    the tab was opened
     hide()    the tab was closed
   They use the one WebSocket that app.js already has open. Message format: docs/websocket-message.md. */

const $dt = (id) => document.getElementById(id);
const dtNum = (v, d) => (v === null || v === undefined || !Number.isFinite(+v) ? "--" : (+v).toFixed(d));
const DT_DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const dtCompass = (deg) => DT_DIRS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
function dtSet(id, text) { const e = $dt(id); if (e && e.textContent !== text) e.textContent = text; }
// Copy text to the clipboard. Calls done(true/false). Never throws.
function dtCopy(text, done) {
  try { navigator.clipboard.writeText(text).then(() => done(true), () => done(false)); } catch (e) { done(false); }
}


/* =====================================================================================================
   RAW DATA: the 18 numbers of the newest packet, exactly as the drone sent them
   ===================================================================================================== */
const RawTab = (() => {
  // name, unit, plain-words meaning (docs/packet-format.md)
  const FIELDS = [
    ["seq", "", "packet counter, +1 for every packet the drone makes"],
    ["t_ms", "ms", "the drone's own clock since power-on"],
    ["ax", "m/s²", "acceleration towards the nose"],
    ["ay", "m/s²", "acceleration towards the left wing"],
    ["az", "m/s²", "acceleration upwards (about +9.81 when level)"],
    ["gx", "°/s", "rotation about the nose (roll)"],
    ["gy", "°/s", "rotation about the wings (pitch)"],
    ["gz", "°/s", "rotation about the vertical (turning)"],
    ["temp_c", "°C", "temperature inside the enclosure"],
    ["press_pa", "Pa", "air pressure (gives the height)"],
    ["hum_pct", "%", "humidity"],
    ["lat", "°", "GPS latitude"],
    ["lon", "°", "GPS longitude"],
    ["alt_gps_m", "m", "GPS altitude above sea level"],
    ["speed_mps", "m/s", "GPS speed over the ground"],
    ["sats", "", "GPS satellites in use"],
    ["fix", "0/1", "1 = the GPS knows where it is"],
    ["vbat_v", "V", "battery voltage"],
  ];
  const OLD_WITHOUT_FIX = [11, 12, 13, 14];   // lat, lon, alt_gps_m, speed_mps repeat the last known value when fix = 0
  const REFRESH_MS = 200;                      // at most 5 repaints a second: easier to read than 10

  let last = null;          // newest telemetry message
  let shown = null;         // what the table shows (the same as `last`, unless paused)
  let paused = false;
  let visible = false;
  let dirty = false;
  let lastPaint = 0;
  const rxTimes = [];       // arrival times (rx_unix_ms) of the last few packets, for the packet rate
  let rows = null;          // the DOM rows, built once
  let copyNote = null, copyTimer = null;

  function build() {
    const host = $dt("rawRows");
    rows = FIELDS.map(([name, unit, note], i) => {
      const row = document.createElement("div");
      row.className = "dt-row";
      row.innerHTML = '<span class="i mono"></span><span class="n mono"></span><span class="v mono">--</span><span class="u"></span><span class="d"></span>';
      row.children[0].textContent = String(i + 1);
      row.children[1].textContent = name;
      row.children[3].textContent = unit;
      row.children[4].textContent = note;
      host.appendChild(row);
      return row;
    });
    $dt("rawPause").addEventListener("click", () => {
      paused = !paused;
      shown = last;          // pausing keeps what is on screen; resuming jumps to the newest packet
      paint(true);
    });
    $dt("rawCopy").addEventListener("click", () => {
      const line = shown && shown.raw ? shown.raw.join(",") : "";
      if (!line) return;
      dtCopy(line, (ok) => {
        copyNote = ok ? "COPIED" : "COPY FAILED";
        paint(true);
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => { copyNote = null; paint(true); }, 1600);
      });
    });
  }

  function packetRate() {
    if (rxTimes.length < 2) return null;
    const span = (rxTimes[rxTimes.length - 1] - rxTimes[0]) / 1000;
    return span > 0 ? (rxTimes.length - 1) / span : null;
  }

  function paint(force) {
    if (!visible) return;
    const now = performance.now();
    if (!force && now - lastPaint < REFRESH_MS) return;
    lastPaint = now;
    dirty = false;
    const m = shown;
    const raw = m && Array.isArray(m.raw) ? m.raw : null;
    $dt("rawPause").textContent = paused ? "RESUME" : "PAUSE";
    $dt("rawPause").setAttribute("aria-pressed", String(paused));
    $dt("rawCopy").textContent = copyNote || "COPY LINE";
    $dt("rawCopy").disabled = !raw;
    dtSet("rawState", paused ? "PAUSED · TABLE IS FROZEN" : (m ? "LIVE" : "WAITING FOR DATA"));
    $dt("rawState").classList.toggle("warn", paused);
    dtSet("rawLine", raw ? raw.join(",") : (m ? "THE BACKEND IS TOO OLD TO SEND THE RAW LINE" : "--"));

    if (m) {
      const d = new Date(m.rx_unix_ms);
      dtSet("rw-time", d.toLocaleTimeString([], { hour12: false }) + "." + String(m.rx_unix_ms % 1000).padStart(3, "0"));
      dtSet("rw-seq", String(m.seq));
      const rate = packetRate();
      dtSet("rw-rate", rate ? rate.toFixed(1) + " /s" : "--");
      dtSet("rw-loss", m.packets_lost + " / " + m.packets_invalid);
    } else {
      for (const id of ["rw-time", "rw-seq", "rw-rate", "rw-loss"]) dtSet(id, "--");
    }
    const noFix = raw && raw[16] === "0";
    rows.forEach((row, i) => {
      dtSet0(row.children[2], raw ? raw[i] : "--");
      row.classList.toggle("old", !!noFix && OLD_WITHOUT_FIX.includes(i));
    });
  }
  function dtSet0(node, text) { if (node.textContent !== text) node.textContent = text; }

  function add(msg) {
    last = msg;
    if (!paused) shown = msg;
    rxTimes.push(msg.rx_unix_ms);
    if (rxTimes.length > 20) rxTimes.shift();
    dirty = true;
  }
  function touch() { if (visible && dirty) paint(false); }
  function show() { visible = true; paint(true); }
  function hide() { visible = false; }

  build();
  setInterval(() => { if (visible && dirty) paint(false); }, REFRESH_MS);
  return { add, touch, show, hide };
})();


/* =====================================================================================================
   TRAJECTORY: where the drone has been, in metres from HOME (the first GPS fix), drawn in 3D
   ===================================================================================================== */
const TrajTab = (() => {
  const MAX_POINTS = 4000;      // when the path gets longer, every second point is dropped (the whole flight stays on screen)
  const VIEWS = { "3D": [0.8, 0.5], TOP: [0, Math.PI / 2], SIDE: [0.8, 0] };   // yaw, pitch
  const COLORS = { grid: "#232A33", axis: "#8E99A8", home: "#3DDC97", drone: "#EDF1F5", pred: "#FFC233", impact: "#FF6B6B", north: "#FF6A1F" };

  let path = [];                // [east, north, up] in metres
  let stride = 1, count = 0;    // keep every `stride`-th sample
  let lastT = null;             // t_ms of the newest message, to notice a drone restart
  let homeKey = null;           // lat,lon of home: a new home means a new flight, so the old path is dropped
  let traj = null;              // newest traj object
  let yaw = VIEWS["3D"][0], pit = VIEWS["3D"][1], zoom = 1;
  let visible = false, dirty = true;
  let canvas = null, ctx = null, W = 0, H = 0, dpr = 1;

  // ----- the six cards -----
  const CARDS = [
    { id: "height", label: "HEIGHT", unit: "m" },
    { id: "home",   label: "FROM HOME", unit: "m" },
    { id: "flown",  label: "DISTANCE FLOWN", unit: "m" },
    { id: "speed",  label: "SPEED · 3D", unit: "m/s" },
    { id: "course", label: "COURSE", unit: "°" },
    { id: "pos",    label: "POSITION", unit: "" },
  ];
  function buildCards() {
    const host = $dt("trajCards");
    host.innerHTML = CARDS.map((c) =>
      '<article class="tile sm" id="tt-' + c.id + '">' +
      '<div class="th"><h2 class="lbl">' + c.label + '</h2><span class="tag" id="tg-' + c.id + '">WAIT</span></div>' +
      '<div class="tv"><span class="val s mono" id="tv-' + c.id + '">--</span><span class="unit" id="tu-' + c.id + '">' + c.unit + '</span></div>' +
      '<div class="foot mono" id="tf-' + c.id + '">WAITING FOR DATA</div></article>').join("");
  }
  function paintCard(id, value, unit, foot, tag, cls) {
    dtSet("tv-" + id, value);
    if (unit !== null) dtSet("tu-" + id, unit);
    dtSet("tf-" + id, foot);
    dtSet("tg-" + id, tag);
    const t = $dt("tt-" + id);
    t.classList.remove("st-warn", "st-crit", "st-stale");
    if (cls) t.classList.add(cls);
  }
  const metres = (v) => (v == null ? ["--", "m"] : Math.abs(v) >= 1000 ? [(v / 1000).toFixed(2), "km"] : [v.toFixed(1), "m"]);

  function paintCards() {
    const t = traj;
    const stale = "st-stale";
    if (!t) {
      for (const c of CARDS) paintCard(c.id, "--", null, "WAITING FOR DATA", "WAIT", stale);
      return;
    }
    const noHome = t.quality === "no_origin";
    const [h, hu] = [dtNum(t.u_m, 1), "m"];
    paintCard("height", h, hu, t.u_m == null ? "WAITING FOR GROUND LEVEL" : "BAROMETER + ACCELEROMETER", t.u_m == null ? "WAIT" : "OK", t.u_m == null ? stale : "");
    const [dh, dhu] = metres(t.dist_home_m);
    paintCard("home", dh, dhu,
      noHome ? "WAITING FOR THE FIRST GPS FIX" : (t.home_bearing_deg == null ? "AT HOME" : "HOME IS " + Math.round(t.home_bearing_deg) + "° " + dtCompass(t.home_bearing_deg)),
      noHome ? "WAIT" : "OK", noHome ? stale : "");
    const [fl, flu] = metres(t.dist_flown_m);
    paintCard("flown", fl, flu, "FROM GPS SPEED", noHome ? "WAIT" : "OK", noHome ? stale : "");
    paintCard("speed", dtNum(t.speed3d_mps, 1), null,
      t.gs_mps == null ? "NO SPEED YET" : "GROUND " + t.gs_mps.toFixed(1) + (t.glide_ratio ? " · GLIDE " + t.glide_ratio : ""),
      t.speed3d_mps == null ? "WAIT" : "OK", t.speed3d_mps == null ? stale : "");
    paintCard("course", t.course_deg == null ? "--" : String(Math.round(t.course_deg)), null,
      (t.course_deg == null ? "TOO SLOW TO HAVE A COURSE" : dtCompass(t.course_deg) + " · ") + "TURN " + (t.turn_rate_dps >= 0 ? "+" : "") + dtNum(t.turn_rate_dps, 1) + "°/S",
      t.course_deg == null ? "WAIT" : "OK", t.course_deg == null ? stale : "");
    const q = t.quality;
    paintCard("pos", t.pos_sigma_m == null ? "--" : "±" + t.pos_sigma_m.toFixed(1), t.pos_sigma_m == null ? "" : "m",
      q === "gps" ? "CORRECTED BY GPS" : q === "predicted" ? "GPS OLD · " + dtNum(t.gps_age_s, 0) + " S · GUESSING" : "NO HOME YET",
      q === "gps" ? "GPS" : q === "predicted" ? "PREDICTED" : "NO HOME",
      q === "gps" ? "" : q === "predicted" ? "st-warn" : stale);

    // the note above the picture
    const note = $dt("trajNote");
    const imp = t.pred && t.pred.impact;
    if (imp) {
      note.textContent = "IF IT KEEPS DESCENDING LIKE THIS: GROUND IN " + imp.t_s.toFixed(0) + " S, " + Math.round(Math.hypot(imp.e_m, imp.n_m)) + " M FROM HOME";
      note.className = "dt-note warn";
    } else if (noHome) {
      note.textContent = "WAITING FOR THE FIRST GPS FIX. THE PATH STARTS THERE (HOME)";
      note.className = "dt-note";
    } else {
      note.textContent = "PATH SINCE THE FIRST GPS FIX · " + path.length + " POINTS";
      note.className = "dt-note";
    }
  }

  // ----- the data -----
  function add(msg) {
    const t = msg.traj;
    if (!t) return;
    traj = t;
    // The drone's clock went back: it restarted, so this is a new flight and the old path does not belong to it.
    if (lastT !== null && msg.t_ms + 2000 < lastT) { path = []; stride = 1; count = 0; dirty = true; }
    lastT = msg.t_ms;
    if (t.home) {
      const key = t.home.lat + "," + t.home.lon;
      if (homeKey !== null && key !== homeKey) { path = []; stride = 1; count = 0; }   // a new flight
      homeKey = key;
    }
    if (t.e_m == null || t.n_m == null) return;
    if (count++ % stride !== 0) return;
    path.push([t.e_m, t.n_m, t.u_m == null ? 0 : t.u_m]);
    if (path.length > MAX_POINTS) { path = path.filter((_, i) => i % 2 === 0); stride *= 2; }
    dirty = true;
  }
  function clearPath() { path = []; stride = 1; count = 0; dirty = true; draw(); }

  // ----- drawing -----
  function resize() {
    if (!canvas) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = canvas.clientWidth; H = canvas.clientHeight;
    if (!W || !H) return;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    dirty = true;
  }
  function niceRange(v) {      // 20, 50, 100, 200, 500 ... so the grid numbers are round
    const steps = [20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 2000, 5000, 10000, 20000, 50000];
    return steps.find((s) => s >= v) || Math.ceil(v / 1000) * 1000;
  }
  function draw() {
    if (!ctx || !W || !H) return;
    dirty = false;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const pred = traj && traj.pred;
    const imp = pred && pred.impact;
    let reach = 10;
    for (const [e, n, u] of path) reach = Math.max(reach, Math.abs(e), Math.abs(n), Math.abs(u));
    if (pred) reach = Math.max(reach, Math.abs(pred.e_m), Math.abs(pred.n_m), Math.abs(pred.u_m));
    if (imp) reach = Math.max(reach, Math.abs(imp.e_m), Math.abs(imp.n_m));
    const R = niceRange(reach * 1.05);
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pit), sp = Math.sin(pit);
    const s = (Math.min(W, H * 1.35) / 2.5 / R) * zoom;
    const baseY = H * (0.5 + 0.12 * cp);
    const P = (e, n, u) => {
      const x = e * cy - n * sy, y = e * sy + n * cy;
      return [W / 2 + x * s, baseY - (u * cp + y * sp) * s];
    };
    const line = (a, b) => { ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); };
    const small = W < 520;

    // ground grid: 8 x 8 squares, the squares are R/4 metres wide
    ctx.lineWidth = 1; ctx.strokeStyle = COLORS.grid;
    for (let k = -4; k <= 4; k++) {
      const v = (k * R) / 4;
      line(P(-R, v, 0), P(R, v, 0));
      line(P(v, -R, 0), P(v, R, 0));
    }
    ctx.font = (small ? 10 : 12) + 'px "Cascadia Mono", Consolas, ui-monospace, monospace';
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillStyle = COLORS.north; { const p = P(0, R * 1.12, 0); ctx.fillText("N", p[0], p[1]); }
    ctx.fillStyle = COLORS.axis;
    for (const [l, e, n] of [["S", 0, -R * 1.12], ["E", R * 1.12, 0], ["W", -R * 1.12, 0]]) { const p = P(e, n, 0); ctx.fillText(l, p[0], p[1]); }
    ctx.textAlign = "left";
    ctx.fillText("GRID SQUARE " + R / 4 + " M", 10, 16);
    // height axis at home
    if (pit < 1.5) {
      ctx.strokeStyle = "#3A4450"; line(P(0, 0, 0), P(0, 0, R));
      const top = P(0, 0, R); ctx.fillStyle = COLORS.axis; ctx.fillText(R + " m UP", top[0] + 6, top[1]);
    }

    if (path.length < 1) {
      ctx.textAlign = "center"; ctx.fillStyle = COLORS.axis;
      ctx.fillText("WAITING FOR A GPS FIX", W / 2, H / 2);
      return;
    }
    // shadow of the path on the ground, then the path itself, coloured by height
    ctx.strokeStyle = "rgba(142,153,168,.35)"; ctx.lineWidth = 1;
    ctx.beginPath(); path.forEach(([e, n], i) => { const p = P(e, n, 0); if (i) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]); }); ctx.stroke();
    ctx.lineWidth = 2.5; ctx.lineCap = "round";
    const maxU = Math.max(10, ...path.map((p) => p[2]));
    for (let i = 1; i < path.length; i++) {
      ctx.strokeStyle = "hsl(" + (205 - Math.min(1, Math.max(0, path[i][2] / maxU)) * 185) + ",90%,58%)";
      line(P(path[i - 1][0], path[i - 1][1], path[i - 1][2]), P(path[i][0], path[i][1], path[i][2]));
    }
    // home
    const home = P(0, 0, 0);
    ctx.fillStyle = COLORS.home; ctx.beginPath(); ctx.arc(home[0], home[1], 5, 0, 7); ctx.fill();
    ctx.fillStyle = COLORS.home; ctx.textAlign = "left"; ctx.fillText("HOME", home[0] + 9, home[1] + 1);
    // the straight-line guess: where it will be in a few seconds, and where it would hit the ground
    const [e, n, u] = path[path.length - 1];
    const now = P(e, n, u);
    if (pred && traj.quality !== "no_origin") {
      const g = P(pred.e_m, pred.n_m, pred.u_m);
      ctx.setLineDash([5, 5]); ctx.strokeStyle = COLORS.pred; ctx.lineWidth = 1.5; line(now, g); ctx.setLineDash([]);
      ctx.strokeStyle = COLORS.pred; ctx.beginPath(); ctx.arc(g[0], g[1], 5, 0, 7); ctx.stroke();
    }
    if (imp) {
      const g = P(imp.e_m, imp.n_m, 0);
      ctx.strokeStyle = COLORS.impact; ctx.lineWidth = 2.5;
      line([g[0] - 6, g[1] - 6], [g[0] + 6, g[1] + 6]); line([g[0] - 6, g[1] + 6], [g[0] + 6, g[1] - 6]);
    }
    // the drone, with a thin line down to the ground
    ctx.strokeStyle = "rgba(237,241,245,.35)"; ctx.lineWidth = 1; line(now, P(e, n, 0));
    ctx.fillStyle = COLORS.drone; ctx.beginPath(); ctx.arc(now[0], now[1], 6, 0, 7); ctx.fill();
    ctx.strokeStyle = COLORS.north; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(now[0], now[1], 9, 0, 7); ctx.stroke();
  }

  // ----- controls -----
  function setView(name) {
    [yaw, pit] = VIEWS[name]; zoom = 1; dirty = true; draw(); markViews(name);
  }
  function markViews(active) {
    document.querySelectorAll("[data-tview]").forEach((b) => {
      const on = b.getAttribute("data-tview") === active;
      b.setAttribute("aria-pressed", String(on));
    });
  }
  function build() {
    buildCards();
    canvas = $dt("trajCv");
    ctx = canvas.getContext("2d");
    document.querySelectorAll("[data-tview]").forEach((b) => b.addEventListener("click", () => setView(b.getAttribute("data-tview"))));
    $dt("trajZoomIn").addEventListener("click", () => { zoom = Math.min(6, zoom * 1.25); dirty = true; draw(); });
    $dt("trajZoomOut").addEventListener("click", () => { zoom = Math.max(0.3, zoom / 1.25); dirty = true; draw(); });
    $dt("trajClear").addEventListener("click", clearPath);

    // drag to turn the picture (a finger on a phone turns it sideways only, so the page can still scroll up and down)
    let drag = null;
    canvas.addEventListener("pointerdown", (ev) => { drag = { x: ev.clientX, y: ev.clientY, touch: ev.pointerType === "touch" }; try { canvas.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ } });
    canvas.addEventListener("pointermove", (ev) => {
      if (!drag) return;
      yaw += (ev.clientX - drag.x) * 0.01;
      if (!drag.touch) pit = Math.max(0, Math.min(Math.PI / 2, pit + (ev.clientY - drag.y) * 0.01));
      drag.x = ev.clientX; drag.y = ev.clientY;
      markViews(null); dirty = true; draw();
    });
    const end = () => { drag = null; };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    canvas.addEventListener("keydown", (ev) => {      // the arrow keys and + / - do the same for keyboard users
      const k = ev.key;
      if (k === "ArrowLeft") yaw -= 0.1; else if (k === "ArrowRight") yaw += 0.1;
      else if (k === "ArrowUp") pit = Math.min(Math.PI / 2, pit + 0.1); else if (k === "ArrowDown") pit = Math.max(0, pit - 0.1);
      else if (k === "+" || k === "=") zoom = Math.min(6, zoom * 1.25); else if (k === "-") zoom = Math.max(0.3, zoom / 1.25);
      else return;
      ev.preventDefault(); markViews(null); dirty = true; draw();
    });
    if (window.ResizeObserver) new ResizeObserver(() => { if (visible) { resize(); draw(); } }).observe(canvas);
    markViews("3D");
  }

  function touch() { if (visible) { paintCards(); if (dirty) draw(); } }
  function show() { visible = true; resize(); paintCards(); draw(); }
  function hide() { visible = false; }

  build();
  return { add, touch, show, hide };
})();


/* =====================================================================================================
   LIMITS: change when WARNING and CRITICAL alerts appear (saved in config/thresholds.yaml)
   ===================================================================================================== */
const LimitsTab = (() => {
  // id = the name in config/thresholds.yaml. now() gives the live value, so you can see what you are setting limits for.
  const PARAMS = [
    { id: "battery_voltage",       name: "BATTERY VOLTAGE",        unit: "V",   step: 0.05, digits: 2, now: (m) => m.vbat_v },
    { id: "tilt",                  name: "TILT · ROLL OR PITCH",   unit: "°",   step: 1,    digits: 1, now: (m) => (Number.isFinite(m.roll_deg) && Number.isFinite(m.pitch_deg) ? Math.max(Math.abs(m.roll_deg), Math.abs(m.pitch_deg)) : null) },
    { id: "total_acceleration",    name: "G-FORCE",                unit: "g",   step: 0.1,  digits: 2, now: (m) => m.accel_total_g },
    { id: "descent_rate",          name: "DESCENT RATE",           unit: "m/s", step: 0.1,  digits: 1, now: (m) => (Number.isFinite(m.vspeed_mps) ? Math.max(0, -m.vspeed_mps) : null) },
    { id: "enclosure_temperature", name: "ENCLOSURE TEMP",         unit: "°C",  step: 0.5,  digits: 1, now: (m) => m.temp_c },
    { id: "gps_satellites",        name: "GPS SATELLITES",         unit: "",    step: 1,    digits: 0, now: (m) => m.sats },
    { id: "link",                  name: "LINK · NO DATA FOR",     unit: "s", step: 0.1,  digits: 1, now: () => null },
  ];
  const LABEL = {
    warning_below: "WARNING BELOW", critical_below: "CRITICAL BELOW",
    warning_above: "WARNING ABOVE", critical_above: "CRITICAL ABOVE",
    warning_above_s: "WARNING AFTER", critical_above_s: "CRITICAL AFTER",
    hysteresis: "CLEAR MARGIN",
  };
  const ORDER = ["warning_below", "critical_below", "warning_above", "critical_above", "warning_above_s", "critical_above_s", "hysteresis"];

  let loaded = null;        // the limits as the backend has them: { section: { key: number } }
  let last = null;          // newest telemetry message (for the NOW values)
  let visible = false;
  let busy = false;
  let msgTimer = null;
  const inputs = [];        // { section, key, el }
  const api = { onSaved: null };

  function text(id, t) { dtSet(id, t); }
  function say(message, kind) {
    const e = $dt("limMsg");
    e.textContent = message;
    e.className = "dt-msg" + (kind ? " " + kind : "");
    clearTimeout(msgTimer);
    if (kind === "ok") msgTimer = setTimeout(() => { if (e.textContent === message) { e.textContent = ""; e.className = "dt-msg"; } }, 5000);
  }

  function valueOf(inp) { return inp.el.value.trim() === "" ? NaN : Number(inp.el.value); }
  function changed() { return inputs.some((i) => valueOf(i) !== loaded[i.section][i.key]); }

  function summary(p) {
    const get = (k) => { const i = inputs.find((x) => x.section === p.id && x.key === k); return i ? i.el.value.trim() : null; };
    const u = p.unit ? " " + p.unit : "";
    const hy = get("hysteresis");
    if (get("warning_below") !== null)
      return "WARNING below " + get("warning_below") + u + ", CRITICAL below " + get("critical_below") + u + ". Clears again " + hy + u + " back inside the limit.";
    if (get("warning_above") !== null)
      return "WARNING above " + get("warning_above") + u + ", CRITICAL above " + get("critical_above") + u + ". Clears again " + hy + u + " back inside the limit.";
    return "WARNING after " + get("warning_above_s") + " s with no data, CRITICAL after " + get("critical_above_s") + " s. Clears with the next packet.";
  }
  function refreshState() {
    if (!loaded) return;
    const dirty = changed();
    for (const i of inputs) i.el.classList.toggle("changed", valueOf(i) !== loaded[i.section][i.key]);
    for (const p of PARAMS) { const s = $dt("limsum-" + p.id); if (s) s.textContent = summary(p); }
    $dt("limSave").disabled = busy || !dirty;
    $dt("limUndo").disabled = busy || !dirty;
    $dt("limDirty").hidden = !dirty;
  }

  function render(cfg) {
    loaded = {};
    inputs.length = 0;
    const host = $dt("limCards");
    host.textContent = "";
    for (const p of PARAMS) {
      const sec = cfg[p.id];
      if (!sec || typeof sec !== "object") continue;
      loaded[p.id] = {};
      const card = document.createElement("section");
      card.className = "panel dt-lim";
      card.innerHTML = '<div class="ph"><span class="pl"></span><span class="pc mono" id="limnow-' + p.id + '"></span></div>' +
        '<div class="dt-fields"></div><div class="dt-sum" id="limsum-' + p.id + '"></div>';
      card.querySelector(".pl").textContent = p.name + (p.unit ? " · " + p.unit : "");
      const fields = card.querySelector(".dt-fields");
      for (const key of ORDER.filter((k) => k in sec)) {
        loaded[p.id][key] = Number(sec[key]);
        const lab = document.createElement("label");
        lab.className = "dt-f";
        const cap = document.createElement("span");
        cap.textContent = LABEL[key] || key.toUpperCase();
        const el = document.createElement("input");
        el.type = "number"; el.step = String(p.step); el.inputMode = "decimal";
        el.className = "mono " + (key.startsWith("warning") ? "w" : key.startsWith("critical") ? "c" : "");
        el.value = String(sec[key]);
        el.id = "lim-" + p.id + "-" + key;
        lab.htmlFor = el.id;
        el.addEventListener("input", refreshState);
        lab.append(cap, el);
        fields.appendChild(lab);
        inputs.push({ section: p.id, key, el });
      }
      host.appendChild(card);
    }
    refreshState();
    paintNow();
  }

  function paintNow() {
    if (!visible || !loaded) return;
    for (const p of PARAMS) {
      const e = $dt("limnow-" + p.id);
      if (!e) continue;
      const v = last ? p.now(last) : null;
      e.textContent = v === null || v === undefined ? "" : "NOW " + dtNum(v, p.digits) + (p.unit ? " " + p.unit : "");
    }
  }

  function load(quiet) {
    return fetch("/api/thresholds").then((r) => r.json()).then((cfg) => {
      render(cfg);
      if (!quiet) say("", "");
    }).catch(() => say("COULD NOT LOAD THE LIMITS FROM THE BACKEND", "bad"));
  }

  function save() {
    if (busy || !loaded || !changed()) return;
    const body = {};
    for (const i of inputs) {
      const v = valueOf(i);
      if (v === loaded[i.section][i.key]) continue;
      if (!Number.isFinite(v)) { say(i.section.replace(/_/g, " ").toUpperCase() + " · " + (LABEL[i.key] || i.key) + " MUST BE A NUMBER", "bad"); return; }
      (body[i.section] ||= {})[i.key] = v;
    }
    busy = true; refreshState(); say("SAVING…", "");
    fetch("/api/thresholds", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok) { say((data.error || "NOT SAVED").toUpperCase(), "bad"); return; }
        render(data);
        say("SAVED · THE NEW LIMITS WORK NOW AND STAY AFTER A RESTART", "ok");
        if (api.onSaved) api.onSaved(data);
      })
      .catch(() => say("NOT SAVED · THE BACKEND DID NOT ANSWER", "bad"))
      .finally(() => { busy = false; refreshState(); });
  }

  function undo() {
    for (const i of inputs) i.el.value = String(loaded[i.section][i.key]);
    refreshState();
    say("", "");
  }

  function add(msg) { last = msg; }
  function touch() { paintNow(); }
  function show() { visible = true; paintNow(); }
  function hide() { visible = false; }

  $dt("limSave").addEventListener("click", save);
  $dt("limUndo").addEventListener("click", undo);
  load(true);
  api.add = add; api.touch = touch; api.show = show; api.hide = hide; api.reload = () => load(true);
  return api;
})();
