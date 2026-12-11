"""Flight analysis on the laptop: what state is the flight in, is it behaving normally, how long will the battery last.

Everything here is added to the telemetry message under the key "analysis". Parts:

  phase     Rule-based (GROUND / CLIMB / CRUISE / HOVER / DESCENT / LANDING). Rules, not ML, because there
            are no labelled flights yet. Explainable and good enough to tell the dashboard what is happening.
  anomaly   A trained model (Isolation Forest) that scores how unusual the last 5 s of flight look compared
            with the flights it was trained on. It stays "no_model" until you train one with
            tools/train_anomaly.py on your own recorded flights (data/raw/*.csv, written by the recorder).
  battery   Straight-line trend of the battery voltage -> rough time until the warning and critical limits.
            Only meaningful once the real battery divider is wired (the firmware sends a fixed 4.00 V until then:
            the status says "flat" in that case).
  rth       Time to fly home and land at the current cruise speed, compared with the battery estimate.
  health    One 0-100 number built from the alerts and the anomaly level. The formula is below, nothing hidden.
  summary   Max altitude / speed / g, distance, flight time, and a timeline of events (served at /api/summary).

The anomaly model sees only what the 10 Hz packet carries, so it cannot see vibration faster than 5 Hz.
"""
import math
from collections import deque
from pathlib import Path

import numpy as np

# ---------- the features the anomaly model looks at (5 s window, 10 Hz) ----------
FEATURES = [
    "g_mean", "g_std", "g_max",          # total acceleration in g
    "gyro_rms", "gyro_max",              # rotation rate magnitude, deg/s
    "roll_std", "pitch_std", "tilt_max",  # attitude, deg
    "vs_mean", "vs_std",                 # vertical speed, m/s
    "gs_mean", "gs_std",                 # ground speed, m/s
    "temp_slope_cpm",                    # enclosure temperature trend, deg C per minute
]
# A perfectly steady flight has almost zero spread, which would make the smallest wobble look huge.
# These are the smallest spreads the model is allowed to use when it normalises a feature.
FEATURE_FLOORS = {
    "g_mean": 0.05, "g_std": 0.03, "g_max": 0.08, "gyro_rms": 2.0, "gyro_max": 4.0,
    "roll_std": 1.0, "pitch_std": 1.0, "tilt_max": 3.0, "vs_mean": 0.3, "vs_std": 0.2,
    "gs_mean": 0.5, "gs_std": 0.3, "temp_slope_cpm": 0.5,
}
WINDOW_N = 50                  # samples = 5 s at 10 packets per second
MIN_VALID = 40                 # a window with fewer usable samples is skipped
EVAL_EVERY = 5                 # score the window every 5th packet (2 Hz)

# anomaly score is scaled so 0 = typical for the training flights, 1 = at the edge of what was seen in training
LEVEL_UNUSUAL = 0.7
LEVEL_ANOMALOUS = 1.0
LEVEL_PERSIST = 3              # evaluations in a row before the level changes (1.5 s)

# ---------- phase rules (m, m/s) ----------
GROUND_ALT_M = 1.5
GROUND_VS_MPS = 1.0
CLIMB_VS = 1.0
DESCENT_VS = -1.0
LANDING_ALT_M = 6.0
CRUISE_GS = 2.0
PHASE_PERSIST = 5              # packets in a row before the phase changes (0.5 s)

# ---------- battery / return-home assumptions: change to match your drone ----------
BATT_MIN_SAMPLES = 20          # 1 Hz samples needed before a trend is shown
BATT_FLAT_V = 0.02             # total movement below this over 30 s+ = sensing off or placeholder
BATT_SLOPE_MIN = -1e-4         # V/s: flatter than this counts as "stable"
DEFAULT_CRUISE_MPS = 4.0
DESCENT_RATE_HOME_MPS = 2.0    # how fast it comes down at the end of a return

FEATURES_MODEL_PATH = Path(__file__).resolve().parents[2] / "models" / "anomaly.joblib"

AIRBORNE = ("CLIMB", "CRUISE", "HOVER", "DESCENT", "LANDING")


def window_features(win) -> dict | None:
    """win: list of (t_s, g, gyro_mag, roll, pitch, vs, gs, temp). Returns {feature: value} or None."""
    a = np.array(win, dtype=float)
    if len(a) < WINDOW_N:
        return None
    t, g, gy, roll, pitch, vs, gs, temp = a.T
    ok = np.isfinite(a).all(axis=1)
    if ok.sum() < MIN_VALID:
        return None
    t, g, gy, roll, pitch, vs, gs, temp = (x[ok] for x in (t, g, gy, roll, pitch, vs, gs, temp))
    span_min = max((t[-1] - t[0]) / 60.0, 1e-6)
    slope = float(np.polyfit(t - t[0], temp, 1)[0] * 60.0) if (t[-1] - t[0]) > 1.0 else 0.0
    return {
        "g_mean": float(g.mean()), "g_std": float(g.std()), "g_max": float(g.max()),
        "gyro_rms": float(math.sqrt(float((gy ** 2).mean()))), "gyro_max": float(gy.max()),
        "roll_std": float(roll.std()), "pitch_std": float(pitch.std()),
        "tilt_max": float(max(np.abs(roll).max(), np.abs(pitch).max())),
        "vs_mean": float(vs.mean()), "vs_std": float(vs.std()),
        "gs_mean": float(gs.mean()), "gs_std": float(gs.std()),
        "temp_slope_cpm": slope if span_min > 0 else 0.0,
    }


class FlightAnalyzer:
    def __init__(self, thresholds: dict, model_path: Path | None = FEATURES_MODEL_PATH):
        self.cfg = thresholds
        self._model = None
        self.model_status = "no_model"
        self._load_model(model_path)
        self.reset()

    # ---------- model ----------
    def _load_model(self, path):
        if path is None or not Path(path).exists():
            return
        try:
            import joblib
            m = joblib.load(path)
            if list(m["features"]) != FEATURES:
                raise ValueError("model was trained with different features: retrain it")
            self._model = m
            self.model_status = "ok"
        except Exception as exc:  # a broken model file must never stop the backend
            self.model_status = "model_error"
            print(f"[ANALYSIS] Could not load {path}: {type(exc).__name__}: {exc}")

    def reset(self):
        self._win: deque = deque(maxlen=WINDOW_N)
        self._n = 0
        self.last_features: dict | None = None     # also read by tools/train_anomaly.py
        self._anom = {"status": self.model_status if self._model is None else "warming_up",
                      "score": None, "level": None, "top": []}
        self._level = "OK"
        self._lvl_cand, self._lvl_count = "OK", 0
        # phase
        self.phase = "UNKNOWN"
        self._phase_cand, self._phase_count = "UNKNOWN", 0
        self._phase_since_ms: int | None = None
        # battery / return
        self._batt: deque = deque(maxlen=90)
        self._last_batt_ms: int | None = None
        self._cruise: deque = deque(maxlen=300)
        # summary and timeline
        self._events: list = []
        self._prev_alert_params: set = set()
        self._sum = {"takeoff_ms": None, "landing_ms": None, "last_ms": None, "max_alt_m": None, "max_gs_mps": None,
                     "max_g": None, "max_tilt_deg": None, "max_dist_home_m": None, "min_vbat_v": None,
                     "dist_flown_m": 0.0}

    # ---------- one packet in, one "analysis" dict out ----------
    def update(self, pkt, telem: dict, traj: dict, alerts: list) -> dict:
        t_ms = pkt.t_ms
        alt = traj["u_m"] if traj["u_m"] is not None else telem["alt_rel_m"]
        vs = traj["v_u"] if traj["v_u"] is not None else telem["vspeed_mps"]
        gs = traj["gs_mps"] if traj["gs_mps"] is not None else (pkt.speed_mps if pkt.fix == 1 else 0.0)

        self._update_phase(t_ms, alt, vs, gs)
        self._update_window(t_ms, pkt, telem, vs, gs)
        self._update_battery(t_ms, pkt.vbat_v)
        self._update_summary(t_ms, telem, traj, alt, gs, pkt.vbat_v)
        self._log_alert_events(t_ms, alerts)

        battery = self._battery_report(telem["vbat_v"])
        rth = self._rth_report(traj, alt, gs, battery)
        health = self._health(alerts)
        return {
            "phase": self.phase,
            "phase_since_s": None if self._phase_since_ms is None else round((t_ms - self._phase_since_ms) / 1000.0, 1),
            "anomaly": self._anom,
            "battery": battery,
            "rth": rth,
            "health": health,
        }

    # ---------- phase ----------
    def _candidate_phase(self, alt, vs, gs) -> str:
        if alt is None or vs is None:
            return "UNKNOWN"
        if alt < GROUND_ALT_M and abs(vs) < GROUND_VS_MPS:
            return "GROUND"
        if alt < LANDING_ALT_M and vs < DESCENT_VS * 0.8:
            return "LANDING"
        if vs > CLIMB_VS:
            return "CLIMB"
        if vs < DESCENT_VS:
            return "DESCENT"
        if gs > CRUISE_GS:
            return "CRUISE"
        return "HOVER"

    def _update_phase(self, t_ms, alt, vs, gs):
        cand = self._candidate_phase(alt, vs, gs)
        if cand == self.phase:
            self._phase_cand, self._phase_count = cand, 0
            return
        if cand == self._phase_cand:
            self._phase_count += 1
        else:
            self._phase_cand, self._phase_count = cand, 1
        if self._phase_count >= PHASE_PERSIST:
            old = self.phase
            self.phase = cand
            self._phase_since_ms = t_ms
            self._phase_cand, self._phase_count = cand, 0
            if old != "UNKNOWN" or cand != "GROUND":
                self._event(t_ms, "phase", f"{old} -> {cand}")
            if (old in AIRBORNE) != (cand in AIRBORNE):
                self._batt.clear()                     # take-off and landing change the load: start the trend again
            if cand in AIRBORNE and self._sum["takeoff_ms"] is None:
                self._sum["takeoff_ms"] = t_ms
            if cand == "GROUND" and old in AIRBORNE:
                self._sum["landing_ms"] = t_ms

    # ---------- anomaly model ----------
    def _update_window(self, t_ms, pkt, telem, vs, gs):
        gyro = math.sqrt(pkt.gx ** 2 + pkt.gy ** 2 + pkt.gz ** 2)
        self._win.append((t_ms / 1000.0, telem["accel_total_g"], gyro, telem["roll_deg"], telem["pitch_deg"],
                          float("nan") if vs is None else vs, gs, pkt.temp_c))
        self._n += 1
        self.last_features = None
        if len(self._win) < WINDOW_N:
            return
        self.last_features = window_features(list(self._win))
        if self._model is None or self.last_features is None or self._n % EVAL_EVERY:
            return
        m = self._model
        x = np.array([self.last_features[f] for f in FEATURES], dtype=float)
        z = (x - m["mean"]) / m["scale"]
        raw = float(-m["model"].score_samples(z.reshape(1, -1))[0])
        score = (raw - m["lo"]) / max(m["hi"] - m["lo"], 1e-6)
        cand = "ANOMALOUS" if score >= LEVEL_ANOMALOUS else ("UNUSUAL" if score >= LEVEL_UNUSUAL else "OK")
        if cand == self._level:
            self._lvl_cand, self._lvl_count = cand, 0
        else:
            self._lvl_count = self._lvl_count + 1 if cand == self._lvl_cand else 1
            self._lvl_cand = cand
            if self._lvl_count >= LEVEL_PERSIST:
                self._event(t_ms, "anomaly", f"{self._level} -> {cand} (score {score:.2f})")
                self._level, self._lvl_count = cand, 0
        top = sorted(zip(FEATURES, z), key=lambda p: -abs(p[1]))[:3]
        self._anom = {"status": "ok", "score": round(max(score, 0.0), 2), "level": self._level,
                      "top": [{"feature": f, "z": round(float(v), 1)} for f, v in top]}

    # ---------- battery and return home ----------
    def _update_battery(self, t_ms, vbat):
        if self._last_batt_ms is None or t_ms - self._last_batt_ms >= 1000:
            self._last_batt_ms = t_ms
            self._batt.append((t_ms / 1000.0, vbat))

    def _battery_report(self, vbat) -> dict:
        n = len(self._batt)
        rep = {"status": "collecting", "slope_v_per_min": None, "eta_warn_s": None, "eta_crit_s": None}
        if n < BATT_MIN_SAMPLES:
            return rep
        t = np.array([p[0] for p in self._batt])
        v = np.array([p[1] for p in self._batt])
        if (t[-1] - t[0]) >= 30.0 and (v.max() - v.min()) < BATT_FLAT_V:
            rep["status"] = "flat"          # no change: the divider is not wired (placeholder) or the pack is idle
            return rep
        slope = float(np.polyfit(t - t[0], v, 1)[0])
        rep["slope_v_per_min"] = round(slope * 60.0, 3)
        if slope > BATT_SLOPE_MIN:
            rep["status"] = "stable"
            return rep
        c = self.cfg["battery_voltage"]
        rep["status"] = "ok"
        rep["eta_warn_s"] = round(max(0.0, (vbat - c["warning_below"]) / -slope))
        rep["eta_crit_s"] = round(max(0.0, (vbat - c["critical_below"]) / -slope))
        return rep

    def _rth_report(self, traj, alt, gs, battery) -> dict:
        if gs is not None and gs > 1.5:
            self._cruise.append(gs)
        rep = {"time_s": None, "margin_s": None}
        if traj["dist_home_m"] is None:
            return rep
        cruise = float(np.mean(self._cruise)) if len(self._cruise) >= 20 else DEFAULT_CRUISE_MPS
        t = traj["dist_home_m"] / max(cruise, 2.0) + max(alt or 0.0, 0.0) / DESCENT_RATE_HOME_MPS
        rep["time_s"] = round(t)
        if battery["eta_crit_s"] is not None:
            rep["margin_s"] = round(battery["eta_crit_s"] - t)
        return rep

    # ---------- health score ----------
    def _health(self, alerts) -> dict:
        crit = sum(1 for a in alerts if a["severity"] == "CRITICAL")
        warn = sum(1 for a in alerts if a["severity"] == "WARNING")
        penalty = 40 * crit + 15 * warn + (20 if self._level == "ANOMALOUS" else 8 if self._level == "UNUSUAL" else 0)
        score = max(0, 100 - penalty)
        return {"score": score, "label": "GOOD" if score >= 80 else ("CHECK" if score >= 50 else "POOR")}

    # ---------- summary and events ----------
    def _event(self, t_ms, kind, text):
        self._events.append({"t_ms": t_ms, "kind": kind, "text": text})
        if len(self._events) > 300:
            del self._events[:50]

    def _log_alert_events(self, t_ms, alerts):
        now = {(a["parameter"], a["severity"]) for a in alerts}
        for param, sev in sorted(now - self._prev_alert_params):
            if sev != "INFO":
                self._event(t_ms, "alert", f"{sev} {param}")
        self._prev_alert_params = now

    def _update_summary(self, t_ms, telem, traj, alt, gs, vbat):
        s = self._sum
        s["last_ms"] = t_ms

        def bump(key, v):
            if v is not None and (s[key] is None or v > s[key]):
                s[key] = v
        bump("max_alt_m", alt)
        bump("max_gs_mps", gs)
        bump("max_g", telem["accel_total_g"])
        bump("max_tilt_deg", max(abs(telem["roll_deg"]), abs(telem["pitch_deg"])))
        bump("max_dist_home_m", traj["dist_home_m"])
        if s["min_vbat_v"] is None or vbat < s["min_vbat_v"]:
            s["min_vbat_v"] = vbat
        s["dist_flown_m"] = traj["dist_flown_m"]

    def summary(self) -> dict:
        s = dict(self._sum)
        if s["takeoff_ms"] is not None:
            end = s["landing_ms"] if s["landing_ms"] is not None else s["last_ms"]
            s["flight_time_s"] = round((end - s["takeoff_ms"]) / 1000.0, 1)
        else:
            s["flight_time_s"] = None
        for k in ("max_alt_m", "max_gs_mps", "max_g", "max_tilt_deg", "max_dist_home_m", "dist_flown_m"):
            if s[k] is not None:
                s[k] = round(s[k], 2)
        s["phase"] = self.phase
        s["model_status"] = self.model_status
        s["events"] = list(self._events[-60:])
        return s
