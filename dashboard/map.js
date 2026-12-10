"use strict";

/* The MAP tab (Step 6).

   What it draws, using Leaflet (a map library; the files are in dashboard/vendor/leaflet, so it works offline):
   - the flight track, one point per GPS update (about once a second), with gaps where the GPS fix was lost
   - HOME (the first GPS position this page has seen), distance rings around it, and the drone's marker
   - alert pins: a flag where each active alert began
   - a metre grid as the base map (works with no internet), real map tiles (OpenStreetMap) when you are online,
     or Google Maps when you have set up your own key (see the README). If Google fails, the grid comes back by itself.

   app.js calls three things:
     FlightMap.add(msg)     for every telemetry message, so the track is collected even while this tab is hidden
     FlightMap.touch(ctx)   after every render: "something changed, redraw soon"
     FlightMap.show()/hide() when the tab opens or closes
   The track is only drawn onto the map while the tab is open; opening the tab draws everything collected so far. */
const FlightMap = (() => {
  // ---------- settings ----------
  const DEFAULT_CENTER = [12.9237, 77.4989];   // where the map starts until the first GPS position arrives
  const DEFAULT_ZOOM = 18;
  const SAMPLE_MS = 950;          // one track point per GPS update, about once a second
  const MIN_STEP_M = 0.5;         // while standing still no points are added
  const MAX_POINTS = 5000;        // about 80 minutes of flight
  const DOT_CAP = 1500;           // the little dots on each fix stop being drawn after this many
  const REFRESH_MS = 250;
  const BUCKETS = 16;             // how many shades the ALT / SPEED trail uses
  const TRAIL = { alt: { lo: 0, hi: 100, unit: "m" }, spd: { lo: 0, hi: 12, unit: "m/s" } };  // same ends as the cards' bars
  const PLAIN = "#9FB4C9";
  const RINGS = [50, 100, 150, 200, 500, 1000, 2000];   // metres around HOME
  const DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  // metre-grid line spacing: [thin line, thick line] in metres, picked so thin lines are never closer than about 24 px
  const GRID_STEPS = [[1, 5], [2, 10], [5, 25], [10, 50], [20, 100], [50, 250], [100, 500], [200, 1000], [500, 2500], [1000, 5000], [2000, 10000], [5000, 25000]];
  const NICE = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000];

  const $ = (id) => document.getElementById(id);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const rad = (d) => (d * Math.PI) / 180;

  // ---------- the data (collected all the time) ----------
  const pts = [];          // { lat, lon, alt, spd, rx, brk }   brk = the line does not connect to the point before
  let home = null;         // { lat, lon }
  let lenM = 0;            // track length in metres
  let rangeM = 0;          // farthest distance from home
  let gapPending = false;  // the fix was lost: the next point starts a new line
  let pos = null;          // newest position seen, even without a fix: { lat, lon, fix }
  let lastHdg = 0;

  function distM(a, b) {                 // haversine, metres
    const R = 6371000;
    const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function bearing(a, b) {               // degrees clockwise from north, a to b
    const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
    const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }
  function fm(m) { return m >= 1000 ? (m / 1000).toFixed(2) + " km" : Math.round(m) + " m"; }

  function add(msg) {
    // No position yet: the GPS never had a fix, so the ESP32 bridge sends 0,0 (or nothing). That is not a place on the map.
    // If a track already exists, the next real position starts a new line instead of joining across the gap.
    if (!Number.isFinite(msg.lat) || !Number.isFinite(msg.lon) || (msg.lat === 0 && msg.lon === 0)) { gapPending = pts.length > 0; return; }
    pos = { lat: msg.lat, lon: msg.lon, fix: msg.fix };
    if (msg.heading_deg !== null && msg.heading_deg !== undefined) lastHdg = msg.heading_deg;
    if (msg.fix !== 1) { gapPending = pts.length > 0; return; }   // an old position is not a new track point

    const last = pts[pts.length - 1];
    const rx = msg.rx_unix_ms;
    if (last && !gapPending) {
      const dt = rx - last.rx;
      if (dt >= 0 && dt < SAMPLE_MS) return;                      // too soon: wait for the next GPS update
      if (distM(last, msg) < MIN_STEP_M) return;                  // not moving
    }
    if (pts.length >= MAX_POINTS) return;
    const brk = !last || gapPending;
    const d = brk ? 0 : distM(last, msg);
    const p = { lat: msg.lat, lon: msg.lon, alt: msg.alt_rel_m ?? 0, spd: msg.speed_mps ?? 0, rx, brk };
    if (!home) home = { lat: p.lat, lon: p.lon };
    lenM += d;
    rangeM = Math.max(rangeM, distM(home, p));
    gapPending = false;
    pts.push(p);
  }

  // ---------- the Leaflet map (built the first time the tab opens) ----------
  let map = null, visible = false, dirty = false, ctx = null;
  let baseMode = "grid", viewMode = "follow", trailMode = "plain";
  let gridLayer = null, tileLayer = null;
  let trackGroup = null, dotsGroup = null, ringsGroup = null;
  let homeMarker = null, uavMarker = null, uavEl = null;
  let drawn = 0, curLine = null, curBucket = -1, drawnMode = "plain";
  let homeDrawn = false, ringLayers = [];
  let tileErrors = 0, tileLoads = 0;
  // Google Maps: "idle" (never asked), "loading", "ready" or "failed". googleMsg says why it failed.
  let googleLayer = null, googleType = "satellite", googleStatus = "idle", googleMsg = "", googleApi = null, googleTimer = null;
  // LOCAL (your own area saved from OpenStreetMap): "idle", "loading", "ready" or "failed". localMsg says why it failed.
  let localLayer = null, localStatus = "idle", localMsg = "", localBounds = null, localRoads = [], localZoom = null;
  let fitCount = -1, homeCentred = false;
  const pins = new Map();     // alert parameter -> { marker, key }
  const chipsText = { v: "" };

  // The metre grid: a transparent layer of thin and thick lines, drawn tile by tile.
  // Lines are laid out from HOME, so HOME always sits on a crossing.
  function makeGridLayer() {
    const Grid = L.GridLayer.extend({
      initialize(options) {
        L.GridLayer.prototype.initialize.call(this, options);
        this._origin = { lat: DEFAULT_CENTER[0], lon: DEFAULT_CENTER[1] };
      },
      setOrigin(lat, lon) { this._origin = { lat, lon }; this.redraw(); },
      createTile(coords) {
        const size = this.getTileSize();
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const tile = L.DomUtil.create("canvas", "leaflet-tile");
        tile.width = size.x * dpr; tile.height = size.y * dpr;
        const g = tile.getContext("2d");
        g.scale(dpr, dpr);

        const world = 2 * Math.PI * 6378137;                 // width of the whole map in projected metres
        const tileM = world / Math.pow(2, coords.z);
        const x0 = -world / 2 + coords.x * tileM;            // projected metres at the tile's left edge
        const yTop = world / 2 - coords.y * tileM;           // ... and top edge
        const cosLat = Math.cos(rad(this._origin.lat));
        const mPerPx = 156543.03392 * cosLat / Math.pow(2, coords.z);   // real ground metres per screen pixel
        const [minor, major] = gridSteps(mPerPx);
        const o = L.CRS.EPSG3857.project(L.latLng(this._origin.lat, this._origin.lon));
        const stepP = minor / cosLat;                        // projected metres between thin lines
        const ratio = Math.round(major / minor);
        const pxPerP = size.x / tileM;

        const lines = (thick) => {
          g.beginPath();
          const nx0 = Math.ceil((x0 - o.x) / stepP), nx1 = Math.floor((x0 + tileM - o.x) / stepP);
          for (let n = nx0; n <= nx1; n++) {
            if ((n % ratio === 0) !== thick) continue;
            const px = Math.round((o.x + n * stepP - x0) * pxPerP) + 0.5;
            g.moveTo(px, 0); g.lineTo(px, size.y);
          }
          const ny0 = Math.ceil((yTop - tileM - o.y) / stepP), ny1 = Math.floor((yTop - o.y) / stepP);
          for (let n = ny0; n <= ny1; n++) {
            if ((n % ratio === 0) !== thick) continue;
            const py = Math.round((yTop - (o.y + n * stepP)) * pxPerP) + 0.5;
            g.moveTo(0, py); g.lineTo(size.x, py);
          }
          g.stroke();
        };
        g.lineWidth = 1;
        g.strokeStyle = "#18202A"; lines(false);
        g.strokeStyle = "#2B3744"; lines(true);
        return tile;
      },
    });
    return new Grid({ tileSize: 256, minZoom: 10, maxZoom: 21 });
  }
  function gridSteps(mPerPx) {
    for (const s of GRID_STEPS) if (s[0] / mPerPx >= 24) return s;
    return GRID_STEPS[GRID_STEPS.length - 1];
  }
  const mPerPxNow = () => 156543.03392 * Math.cos(rad(map.getCenter().lat)) / Math.pow(2, map.getZoom());

  function ensureMap() {
    if (map) return true;
    if (typeof L === "undefined") {
      $("mapvp").innerHTML = '<p class="nolib">The map library was not found. Check that dashboard/vendor/leaflet/leaflet.js exists.</p>';
      return false;
    }
    map = L.map("mapvp", {
      zoomControl: false, attributionControl: false, scrollWheelZoom: false,   // wheel scrolls the page area, not the map
      zoomSnap: 1, minZoom: 10, maxZoom: 21, inertia: true,
    });
    const start = pos || { lat: DEFAULT_CENTER[0], lon: DEFAULT_CENTER[1] };
    map.setView([start.lat, start.lon], DEFAULT_ZOOM);

    gridLayer = makeGridLayer();
    tileLayer = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxNativeZoom: 19, maxZoom: 21, minZoom: 10 });
    tileLayer.on("tileerror", () => { tileErrors++; dirty = true; });
    tileLayer.on("tileload", () => { tileLoads++; dirty = true; });
    if (home) gridLayer.setOrigin(home.lat, home.lon);
    gridLayer.addTo(map);    // the grid is the starting base (the same call applyBase makes)

    ringsGroup = L.layerGroup().addTo(map);
    trackGroup = L.layerGroup().addTo(map);
    dotsGroup = L.layerGroup().addTo(map);

    map.on("dragstart", () => setView(null));       // the person is moving the map: stop following
    map.on("zoomend moveend", () => {
      dirty = true; updateRings();
      if (baseMode === "local" && map.getZoom() !== localZoom) restyleLocal();   // roads keep their real width as you zoom
    });
    new ResizeObserver(() => { if (visible && map) { map.invalidateSize(); dirty = true; } }).observe($("mapvp"));
    return true;
  }

  // ---------- track drawing ----------
  const ramp = (f) => {
    const a = [58, 78, 98], b = [236, 243, 250];
    return "rgb(" + a.map((v, i) => Math.round(v + (b[i] - v) * f)).join(",") + ")";
  };
  function bucketOf(p) {
    if (trailMode === "plain") return 0;
    const t = TRAIL[trailMode];
    const v = trailMode === "alt" ? p.alt : p.spd;
    return Math.round(clamp((v - t.lo) / (t.hi - t.lo), 0, 1) * (BUCKETS - 1));
  }
  const colourOf = (b) => (trailMode === "plain" ? PLAIN : ramp(b / (BUCKETS - 1)));

  function drawFrom(i0) {
    for (let i = i0; i < pts.length; i++) {
      const p = pts[i], prev = pts[i - 1];
      const ll = [p.lat, p.lon];
      const b = bucketOf(p);
      if (i < DOT_CAP) {
        L.circleMarker(ll, { radius: 3.5, color: "#0B0F13", weight: 1, fillColor: colourOf(b), fillOpacity: 1, interactive: false }).addTo(dotsGroup);
      }
      if (p.brk || !prev) { curLine = null; continue; }                // pen lifted: do not join across a gap
      if (curLine && curBucket === b) {
        curLine.addLatLng(ll);                                         // same shade: keep extending one line
      } else {
        curLine = L.polyline([[prev.lat, prev.lon], ll], { color: colourOf(b), weight: 3, opacity: 1, lineJoin: "round", interactive: false }).addTo(trackGroup);
        curBucket = b;
      }
    }
    drawn = pts.length;
  }
  function rebuildTrack() {
    trackGroup.clearLayers(); dotsGroup.clearLayers();
    curLine = null; curBucket = -1; drawn = 0; drawnMode = trailMode;
    drawFrom(0);
  }
  function syncTrack() {
    if (drawnMode !== trailMode) rebuildTrack();
    else if (drawn < pts.length) drawFrom(drawn);
  }

  // ---------- home, rings, the drone ----------
  const icon = (html) => L.divIcon({ className: "lfm", html, iconSize: [0, 0], iconAnchor: [0, 0] });

  function syncHome() {
    if (!home || homeDrawn) return;
    homeDrawn = true;
    homeMarker = L.marker([home.lat, home.lon], { icon: icon('<div class="home">H<em>HOME</em></div>'), interactive: false, keyboard: false, zIndexOffset: 200 }).addTo(map);
    gridLayer.setOrigin(home.lat, home.lon);
    ringLayers = RINGS.map((r) => ({
      r,
      circle: L.circle([home.lat, home.lon], { radius: r, color: "#34404D", weight: 1, dashArray: "4 4", fill: false, interactive: false }),
      label: L.marker([home.lat + r / 111320, home.lon], { icon: icon('<span class="rg-label">' + fm(r) + "</span>"), interactive: false, keyboard: false }),
      on: false,
    }));
    updateRings();
  }
  function updateRings() {
    if (!map) return;
    const mpp = mPerPxNow();
    for (const R of ringLayers) {
      const px = R.r / mpp;
      const want = px >= 40 && px <= 1400;
      if (want && !R.on) { R.circle.addTo(ringsGroup); R.label.addTo(ringsGroup); R.on = true; }
      else if (!want && R.on) { ringsGroup.removeLayer(R.circle); ringsGroup.removeLayer(R.label); R.on = false; }
    }
  }

  function syncUav() {
    if (!pos) return;
    const ll = [pos.lat, pos.lon];
    if (!uavMarker) {
      uavMarker = L.marker(ll, { icon: icon('<div class="uav"><span class="ring3"></span><span class="ray"></span><span class="tri"></span></div>'), interactive: false, keyboard: false, zIndexOffset: 1000 }).addTo(map);
      uavEl = uavMarker.getElement().querySelector(".uav");
    } else {
      uavMarker.setLatLng(ll);
    }
    const c = ctx || {};
    const stale = !c.live || pos.fix !== 1;
    uavEl.className = "uav" + (stale ? " o" : c.overall === "crit" ? " c" : c.overall === "warn" ? " w" : "") + (c.live && !c.headingValid ? " h" : "");
    const rot = "rotate(" + lastHdg + "deg)";
    uavEl.querySelector(".ray").style.transform = rot;
    uavEl.querySelector(".tri").style.transform = rot;
  }

  // Alert pins: a flag at the place on the track where each active alert began.
  function pinSpot(a) {
    if (!pts.length) return null;
    for (let i = pts.length - 1; i >= 0; i--) if (pts[i].rx <= a.since_unix_ms) return pts[i];
    return pts[0];
  }
  function syncPins() {
    const c = ctx || {};
    const seen = new Set();
    for (const a of c.alerts || []) {
      if (a.parameter === "link") continue;
      const spot = pinSpot(a);
      if (!spot) continue;
      seen.add(a.parameter);
      const key = a.severity + "|" + a.message + "|" + a.since_unix_ms;
      const have = pins.get(a.parameter);
      if (have && have.key === key) continue;
      if (have) map.removeLayer(have.marker);
      const cls = a.severity === "CRITICAL" ? "c" : "w";
      const el = '<button class="pin ' + cls + '" type="button" aria-label="' + a.severity + ' ' + a.message + '"><i></i><b></b></button>';
      const marker = L.marker([spot.lat, spot.lon], { icon: icon(el), keyboard: false, zIndexOffset: 500 }).addTo(map);
      marker.getElement().querySelector("b").textContent = a.severity + " · " + a.message;
      marker.on("click", () => { if (FlightMap.onPin) FlightMap.onPin(a.parameter); });
      pins.set(a.parameter, { marker, key, ll: [spot.lat, spot.lon] });
    }
    for (const [param, p] of pins) if (!seen.has(param)) { map.removeLayer(p.marker); pins.delete(param); }
  }
  function flyToPin(param) {
    const p = pins.get(param);
    if (!p || !map) return false;
    setView(null);
    map.setView(p.ll, Math.max(map.getZoom(), 18), { animate: true });
    return true;
  }

  // ---------- view, base and trail buttons ----------
  function setPressed(attr, value) {
    document.querySelectorAll("[" + attr + "]").forEach((b) => {
      const on = b.getAttribute(attr) === value;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    });
  }
  function setView(mode) {
    viewMode = mode;
    homeCentred = false; fitCount = -1;
    setPressed("data-view", mode || "");
    dirty = true;
  }
  // Which base layer is on the map: only one of grid, local, tiles or Google at a time.
  function applyBase() {
    if (!map) return;
    for (const l of [gridLayer, tileLayer, googleLayer, localLayer]) if (l && map.hasLayer(l)) map.removeLayer(l);
    if (baseMode === "google" && googleLayer) googleLayer.addTo(map);
    else if (baseMode === "local" && localLayer) { localLayer.addTo(map); restyleLocal(); }
    else if (baseMode === "tiles") tileLayer.addTo(map);
    else gridLayer.addTo(map);               // also while Google or LOCAL is still loading
    const vp = $("mapvp");
    vp.classList.toggle("tiles", baseMode === "tiles");
    vp.classList.toggle("gmap", baseMode === "google");
    vp.classList.toggle("sat", baseMode === "google" && googleType !== "roadmap");
    $("mapsec").classList.toggle("gm", baseMode === "google");   // lifts the bottom boxes clear of Google's logo
    $("gtypeRow").hidden = baseMode !== "google";
    setPressed("data-base", baseMode);
    dirty = true;
  }
  function setBase(mode) {                   // the person pressed GRID, LOCAL, TILES or GOOGLE
    googleMsg = ""; localMsg = "";           // a new choice clears the old complaint
    if (mode === "google") { chooseGoogle(); return; }
    if (mode === "local") { chooseLocal(); return; }
    baseMode = mode;
    if (mode === "tiles") { tileErrors = 0; tileLoads = 0; }
    applyBase();
  }

  // ---------- Google Maps ----------
  // Google's own code is loaded from Google (it cannot be saved locally) the first time GOOGLE is pressed, never before,
  // so a page that never uses Google makes no Google request and costs nothing.
  const problem = (text) => Object.assign(new Error(text), { userText: text });
  function loadGoogleApi() {
    if (window.google && window.google.maps && window.google.maps.Map) return Promise.resolve();
    if (googleApi) return googleApi;
    googleApi = fetch("/api/map-config").then((r) => r.json(), () => ({})).then((cfg) => {
      const key = cfg && cfg.google_maps_key;
      if (!key) throw problem("NO GOOGLE KEY · ADD IT TO config/google_maps_key.txt");
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(problem("GOOGLE MAPS DID NOT LOAD · NO INTERNET?")), 12000);
        window.__fdrGoogleReady = () => { clearTimeout(timer); resolve(); };   // Google calls this when its code is ready
        const tag = document.createElement("script");
        tag.async = true;
        tag.src = "https://maps.googleapis.com/maps/api/js?key=" + encodeURIComponent(key) + "&callback=__fdrGoogleReady";
        tag.onerror = () => { clearTimeout(timer); reject(problem("GOOGLE MAPS DID NOT LOAD · NO INTERNET?")); };
        document.head.appendChild(tag);
      });
    });
    googleApi.catch(() => { googleApi = null; });   // so the next press of GOOGLE tries again
    return googleApi;
  }
  // Google calls this by itself when it does not accept the key (wrong key, billing off, website not allowed ...).
  window.gm_authFailure = () => googleFail("GOOGLE REJECTED THE KEY · SEE THE README HELP LIST");

  function dropGoogleLayer() {
    clearTimeout(googleTimer);
    if (googleLayer && map && map.hasLayer(googleLayer)) map.removeLayer(googleLayer);
    googleLayer = null;
  }
  function googleFail(text) {
    googleStatus = "failed"; googleMsg = text;
    dropGoogleLayer();
    baseMode = "grid";                       // back to the grid, which always works
    applyBase();
  }
  function makeGoogleLayer() {
    if (!L.gridLayer || typeof L.gridLayer.googleMutant !== "function") { googleFail("GOOGLE PLUGIN MISSING · CHECK dashboard/vendor/leaflet"); return; }
    dropGoogleLayer();
    googleStatus = "loading";
    googleLayer = L.gridLayer.googleMutant({ type: googleType, minZoom: 10, maxZoom: 21 });
    googleLayer.once("spawned", () => { clearTimeout(googleTimer); googleStatus = "ready"; dirty = true; });
    googleTimer = setTimeout(() => { if (googleStatus === "loading") googleFail("GOOGLE MAP DID NOT START · PRESS F12 AND LOOK AT THE CONSOLE"); }, 10000);
    applyBase();
  }
  function chooseGoogle() {
    if (googleStatus === "loading") return;  // already on its way
    googleStatus = "loading";
    baseMode = "google";
    applyBase();                             // the grid stays visible underneath until Google is ready
    loadGoogleApi().then(() => { if (baseMode === "google") makeGoogleLayer(); else googleStatus = "idle"; },
      (e) => googleFail(e && e.userText ? e.userText : "GOOGLE MAPS FAILED"));
  }
  function setGoogleType(type) {
    googleType = type;
    setPressed("data-gtype", type);
    if (baseMode === "google" && googleLayer) makeGoogleLayer();   // a new layer for the new picture type
    else applyBase();
  }

  // ---------- LOCAL: your own testing area, saved from OpenStreetMap ----------
  // The person exports a small area from openstreetmap.org (an .osm file) and saves it as dashboard/maps/testarea.osm.
  // This reads that file in the browser and draws its roads, paths, buildings, water and green areas, so it works with no internet.
  // The data is OpenStreetMap's (free to use if credited), so the credit is shown on the map while LOCAL is on.
  const LOCAL_URL = "/static/maps/testarea.osm";
  const ROAD_M = { motorway: 14, trunk: 12, primary: 11, secondary: 9, tertiary: 8, unclassified: 6, residential: 6, living_street: 5, road: 6, service: 4 };
  const PATHS = ["footway", "path", "pedestrian", "cycleway", "track", "steps", "bridleway", "corridor"];
  const GREEN = {
    landuse: ["grass", "forest", "meadow", "recreation_ground", "village_green", "orchard", "greenfield", "cemetery"],
    leisure: ["park", "garden", "nature_reserve", "playground", "golf_course"],
    natural: ["wood", "scrub", "grassland", "heath"],
  };
  const FAINT_LANDUSE = ["residential", "commercial", "retail", "industrial", "education", "institutional", "construction", "religious"];

  // How to draw one OpenStreetMap feature, from its tags. o = drawing order (low first), null = do not draw it.
  function classify(t) {
    if (t.building && t.building !== "no") return { o: 4, area: true, fill: "#263341", line: "#3C4E62" };
    const hw = t.highway;
    if (hw) {
      const base = hw.replace(/_link$/, "");
      if (ROAD_M[base]) {
        const w = ROAD_M[base];
        return { o: 9 + w / 100, road: w, min: 1.5, color: base === "service" ? "#3F5164" : (w >= 8 ? "#6E8197" : "#54677B") };
      }
      if (PATHS.includes(hw)) return { o: 8, road: 1.6, min: 1.2, color: "#4A5E73", dash: "4 4" };
      return null;
    }
    if (t.natural === "water" || t.waterway === "riverbank" || t.landuse === "reservoir" || t.landuse === "basin") {
      return { o: 2, area: true, fill: "#14304A", line: "#25557F" };
    }
    if (["river", "stream", "canal", "drain", "ditch"].includes(t.waterway)) {
      return { o: 6, road: t.waterway === "river" || t.waterway === "canal" ? 6 : 2, min: 1.2, color: "#25557F" };
    }
    if (t.railway && !["abandoned", "disused", "proposed", "construction"].includes(t.railway)) {
      return { o: 7, road: 2, min: 1.5, color: "#5C6E82", dash: "8 6" };
    }
    if (["fence", "wall", "retaining_wall", "hedge"].includes(t.barrier)) return { o: 5, road: 0.5, min: 1, color: "#364453", dash: "2 3" };
    if (["pitch", "stadium", "track"].includes(t.leisure)) return { o: 3, area: true, fill: "#1A3A2A", line: "#2E6B4A" };
    for (const k of Object.keys(GREEN)) if (GREEN[k].includes(t[k])) return { o: 1, area: true, fill: "#12261C", line: "#1C3B2B" };
    if (FAINT_LANDUSE.includes(t.landuse) || ["college", "university", "school", "parking"].includes(t.amenity)) {
      return { o: 0, area: true, fill: "#10161C", line: "#1B2530" };
    }
    return null;
  }

  // Reads the text of an .osm file (OpenStreetMap's XML) and returns { bounds, features }.
  function parseOsm(text) {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    const root = doc.documentElement;
    if (!root || root.nodeName !== "osm" || doc.getElementsByTagName("parsererror").length) {
      throw problem("LOCAL MAP FILE NOT READABLE · EXPORT IT AGAIN FROM OPENSTREETMAP.ORG");
    }
    const tagsOf = (el) => {
      const t = {};
      for (const c of el.children) if (c.nodeName === "tag") t[c.getAttribute("k")] = c.getAttribute("v");
      return t;
    };
    const nodes = new Map();
    for (const n of root.getElementsByTagName("node")) {
      const la = parseFloat(n.getAttribute("lat")), lo = parseFloat(n.getAttribute("lon"));
      if (Number.isFinite(la) && Number.isFinite(lo)) nodes.set(n.getAttribute("id"), [la, lo]);
    }
    const ways = new Map();
    for (const w of root.getElementsByTagName("way")) {
      const ids = [];
      for (const c of w.children) if (c.nodeName === "nd") ids.push(c.getAttribute("ref"));
      ways.set(w.getAttribute("id"), { ids, tags: tagsOf(w) });
    }
    const features = [];
    const add = (w, tags) => {
      const st = classify(tags);
      if (!st) return;
      const ll = w.ids.map((id) => nodes.get(id)).filter(Boolean);
      if (ll.length < 2) return;
      features.push({ st, ll, closed: w.ids.length > 3 && w.ids[0] === w.ids[w.ids.length - 1] });
    };
    for (const w of ways.values()) add(w, w.tags);
    // Big areas (lakes, parks, large buildings) are often "multipolygon" relations: draw their outer outlines.
    // (Holes inside them are not cut out.)
    for (const r of root.getElementsByTagName("relation")) {
      const t = tagsOf(r);
      if (t.type !== "multipolygon") continue;
      for (const m of r.children) {
        if (m.nodeName !== "member" || m.getAttribute("type") !== "way") continue;
        const role = m.getAttribute("role");
        if (role !== "outer" && role !== "") continue;
        const w = ways.get(m.getAttribute("ref"));
        if (w) add(w, t);
      }
    }
    if (!features.length) throw problem("LOCAL MAP FILE HAS NOTHING TO DRAW · TRY A BIGGER AREA");

    let bounds;
    const b = root.getElementsByTagName("bounds")[0];
    if (b) {
      const v = ["minlat", "minlon", "maxlat", "maxlon"].map((k) => parseFloat(b.getAttribute(k)));
      if (v.every(Number.isFinite)) bounds = [[v[0], v[1]], [v[2], v[3]]];
    }
    if (!bounds) bounds = L.latLngBounds(features.flatMap((f) => f.ll)).pad(0.02);
    return { bounds, features };
  }

  function buildLocal(parsed) {
    if (!map.getPane("fdrLocal")) { map.createPane("fdrLocal"); map.getPane("fdrLocal").style.zIndex = 250; }   // above the base, below the track
    const renderer = L.canvas({ pane: "fdrLocal", padding: 0.4 });
    const base = { renderer, pane: "fdrLocal", interactive: false };
    const layers = [L.rectangle(parsed.bounds, { ...base, color: "#2B3744", weight: 1, dashArray: "6 6", fill: false })];   // edge of the saved area
    localRoads = [];
    parsed.features.sort((a, b) => a.st.o - b.st.o);
    for (const f of parsed.features) {
      const st = f.st;
      let layer;
      if (st.area && f.closed) layer = L.polygon(f.ll, { ...base, color: st.line, weight: 1, fill: true, fillColor: st.fill, fillOpacity: 1 });
      else if (st.area) layer = L.polyline(f.ll, { ...base, color: st.line, weight: 1 });
      else {
        layer = L.polyline(f.ll, { ...base, color: st.color, weight: st.min, lineCap: "round", lineJoin: "round", dashArray: st.dash });
        localRoads.push({ layer, m: st.road, min: st.min });
      }
      layers.push(layer);
    }
    localLayer = L.layerGroup(layers);
    localBounds = L.latLngBounds(parsed.bounds);
  }
  // Roads are drawn as wide on screen as they are wide on the ground (a 6 m road at 0.5 m per pixel is 12 px), never thinner than "min".
  function restyleLocal() {
    if (!map || !localRoads.length) return;
    localZoom = map.getZoom();
    const mpp = mPerPxNow();
    for (const r of localRoads) r.layer.setStyle({ weight: clamp(r.m / mpp, r.min, 70) });
  }
  function localFail(text) {
    localStatus = "failed"; localMsg = text;
    if (baseMode === "local") baseMode = "grid";   // back to the grid, which always works
    applyBase();
  }
  function chooseLocal() {
    if (!map) return;
    if (localLayer) { baseMode = "local"; applyBase(); return; }   // already read this page load
    if (localStatus === "loading") return;
    localStatus = "loading";
    baseMode = "local";
    applyBase();                              // the grid stays under until the file is ready
    fetch(LOCAL_URL, { cache: "no-cache" })
      .then((r) => {
        if (!r.ok) throw problem("NO LOCAL MAP · SAVE YOUR AREA AS dashboard/maps/testarea.osm");
        return r.text();
      })
      .then((text) => {
        buildLocal(parseOsm(text));
        localStatus = "ready";
        if (baseMode === "local") {
          applyBase();
          if (!pos) map.fitBounds(localBounds, { padding: [40, 40], maxZoom: 19, animate: false });   // no GPS yet: show the saved area
        }
        dirty = true;
      })
      .catch((e) => localFail(e && e.userText ? e.userText : "LOCAL MAP FAILED · PRESS F12 AND LOOK AT THE CONSOLE"));
  }

  function setTrail(mode) {
    trailMode = mode;
    setPressed("data-trail", mode);
    $("legend").hidden = mode === "plain";
    if (mode !== "plain") {
      const t = TRAIL[mode];
      $("legA").textContent = t.lo + " " + t.unit;
      $("legB").textContent = t.hi + " " + t.unit;
    }
    dirty = true;
  }
  function fit() {
    if (!pts.length) return;
    const b = L.latLngBounds(pts.map((p) => [p.lat, p.lon]));
    if (home) b.extend([home.lat, home.lon]);
    map.fitBounds(b, { padding: [90, 90], maxZoom: 19, animate: false });
  }
  function syncView() {
    if (viewMode === "follow" && pos) {
      map.panTo([pos.lat, pos.lon], { animate: true, duration: 0.25, easeLinearity: 1, noMoveStart: true });
    } else if (viewMode === "home" && home && !homeCentred) {
      map.setView([home.lat, home.lon], map.getZoom(), { animate: false });
      homeCentred = true;
    } else if (viewMode === "fit" && pts.length !== fitCount) {
      fit();
      fitCount = pts.length;
    }
  }

  // ---------- the text around the map ----------
  function paintStats() {
    const c = ctx || {};
    const has = pos && home;
    const here = has ? pos : null;
    $("m-dist").textContent = here ? fm(distM(home, here)) : "--";
    $("m-brg").textContent = here ? "BEARING " + Math.round(bearing(home, here)) + "° " + DIRS[Math.round(bearing(home, here) / 45) % 8] : "BEARING --";
    $("m-len").textContent = pts.length ? fm(lenM) : "--";
    $("m-nfix").textContent = pts.length + " GPS FIX" + (pts.length === 1 ? "" : "ES");

    const mpp = mPerPxNow();
    let nice = NICE[0];
    for (const n of NICE) if (n / mpp <= 150) nice = n;
    $("sbar").style.width = Math.round(nice / mpp) + "px";
    const [minor, major] = gridSteps(mpp);
    $("scaleText").textContent = fm(nice) + (baseMode === "grid" ? " · GRID " + minor + " M / " + major + " M" : "");

    $("zoomIn").disabled = map.getZoom() >= map.getMaxZoom();
    $("zoomOut").disabled = map.getZoom() <= map.getMinZoom();

    const veil = $("mapveil");
    veil.hidden = !c.veilText;
    if (c.veilText) $("mapveilText").textContent = c.veilText;
  }
  function paintChips() {
    const c = ctx || {};
    const list = [];
    for (const a of (c.alerts || []).slice(0, 2)) list.push([a.severity === "CRITICAL" ? "c" : "w", a.severity + " · " + a.message]);
    if (c.live && pos && pos.fix !== 1) list.push(["c", "NO GPS FIX · MARKER SHOWS THE LAST KNOWN POSITION"]);
    if (!pos) list.push(["n", "WAITING FOR THE FIRST GPS POSITION"]);
    if (baseMode === "google" && googleStatus === "loading") list.push(["n", "LOADING GOOGLE MAPS…"]);
    if (googleMsg) list.push(["c", googleMsg + " · USING GRID"]);
    if (localMsg) list.push(["c", localMsg + " · USING GRID"]);
    if (baseMode === "local" && localStatus === "loading") list.push(["n", "LOADING LOCAL MAP…"]);
    if (baseMode === "local" && localLayer) {
      list.push(["n", "© OPENSTREETMAP CONTRIBUTORS · ODBL · OPENSTREETMAP.ORG/COPYRIGHT"]);
      if (pos && localBounds && !localBounds.contains([pos.lat, pos.lon])) list.push(["w", "DRONE IS OUTSIDE THE SAVED MAP AREA"]);
    }
    if (baseMode === "tiles") {
      list.push(["n", tileErrors > 2 && tileLoads === 0
        ? "MAP TILES NOT LOADING · NO INTERNET? USE GRID"
        : "MAP © OPENSTREETMAP CONTRIBUTORS"]);
    }
    const sig = list.map((x) => x.join(":")).join("|");
    if (sig === chipsText.v) return;
    chipsText.v = sig;
    const host = $("mapchips");
    host.textContent = "";
    for (const [cls, text] of list) {
      const s = document.createElement("span");
      s.className = "chip2 " + cls;
      s.textContent = text;
      host.appendChild(s);
    }
  }

  function paint() {
    if (!map) return;
    dirty = false;
    syncTrack();
    syncHome();
    syncUav();
    syncPins();
    syncView();
    paintStats();
    paintChips();
  }

  // ---------- what app.js can call ----------
  function touch(c) { ctx = c; dirty = true; }
  function show() {
    visible = true;
    if (!ensureMap()) return;
    map.invalidateSize();
    applyBase();
    homeCentred = false; fitCount = -1;
    paint();
  }
  function hide() { visible = false; }
  function stats() { return { lenM, rangeM, n: pts.length }; }

  function init() {
    document.querySelectorAll("[data-base]").forEach((b) => b.addEventListener("click", () => setBase(b.getAttribute("data-base"))));
    document.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => {
      setView(b.getAttribute("data-view"));
      if (map && visible) paint();
    }));
    document.querySelectorAll("[data-gtype]").forEach((b) => b.addEventListener("click", () => setGoogleType(b.getAttribute("data-gtype"))));
    document.querySelectorAll("[data-trail]").forEach((b) => b.addEventListener("click", () => setTrail(b.getAttribute("data-trail"))));
    $("zoomIn").addEventListener("click", () => { if (map) { if (viewMode === "fit") setView(null); map.zoomIn(); } });
    $("zoomOut").addEventListener("click", () => { if (map) { if (viewMode === "fit") setView(null); map.zoomOut(); } });
    setInterval(() => { if (visible && dirty) paint(); }, REFRESH_MS);
  }
  init();

  return { add, touch, show, hide, stats, flyToPin, onPin: null };
})();
