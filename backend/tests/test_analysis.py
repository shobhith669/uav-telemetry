"""Tests for backend/app/analysis.py and tools/train_anomaly.py."""
import os
import tempfile

import joblib

from backend.app.pipeline import Pipeline
from backend.tests import synthetic as syn
from backend.tests.test_trajectory import run
from tools import train_anomaly


def phases(msgs):
    seen = []
    for _, m in msgs:
        ph = m["analysis"]["phase"]
        if not seen or seen[-1] != ph:
            seen.append(ph)
    return seen


def test_phase_sequence_of_a_normal_flight():
    seen = phases(run(seed=1))
    wanted = ["GROUND", "CLIMB", "CRUISE", "DESCENT", "LANDING", "GROUND"]
    it = iter(seen)
    assert all(any(p == w for p in it) for w in wanted), seen   # in this order, other phases in between are allowed


def test_summary_after_a_flight():
    p = Pipeline(model_path=None)
    for t, line in syn.flight_lines(seed=1):
        p.handle_datagram(line.encode(), 1_000_000 + int(t * 1000), t)
    s = p.summary()
    assert 55.0 < s["max_alt_m"] < 66.0
    assert 5.0 < s["max_gs_mps"] < 8.0
    assert 85.0 < s["flight_time_s"] < 115.0
    assert s["dist_flown_m"] > 300.0
    assert any(e["kind"] == "phase" for e in s["events"])


def test_battery_placeholder_is_reported_flat_not_as_a_trend():
    last = run(seed=1)[-1][1]["analysis"]["battery"]
    assert last["status"] in ("flat", "collecting")
    assert last["eta_warn_s"] is None


def test_battery_estimate_with_a_falling_voltage():
    drop = 0.06   # V per minute
    for t, m in run(seed=1, vbat_drop_v_per_min=drop):
        if 85.0 <= t < 85.1:
            b = m["analysis"]["battery"]
            assert b["status"] == "ok"
            expected = (m["vbat_v"] - 3.5) / (drop / 60.0)
            assert abs(b["eta_warn_s"] - expected) / expected < 0.25
            assert m["analysis"]["rth"]["margin_s"] is not None
            return
    raise AssertionError("no message at 85 s")


def test_anomaly_model_flags_vibration_but_not_normal_flights():
    rows = []
    for seed in (11, 12, 13):
        rows += train_anomaly.collect_lines([l for _, l in syn.flight_lines(seed=seed)])
    payload = train_anomaly.train(rows)
    path = os.path.join(tempfile.mkdtemp(), "anomaly.joblib")
    joblib.dump(payload, path)

    def levels(**kw):
        p = Pipeline(model_path=path)
        out = []
        for t, line in syn.flight_lines(**kw):
            m = p.handle_datagram(line.encode(), 1_000_000 + int(t * 1000), t)
            out.append((t, m["analysis"]["anomaly"]))
        return out

    clean = levels(seed=21)
    assert clean[-1][1]["status"] == "ok"
    assert all(a["level"] != "ANOMALOUS" for _, a in clean if a["level"])      # no false alarm on a normal flight
    shaken = levels(seed=22, fault="vibration")
    hit = [a for t, a in shaken if 58.0 <= t <= 75.0 and a["level"] == "ANOMALOUS"]
    assert hit, "vibration was not flagged"
    assert any(x["feature"] in ("g_std", "g_max", "gyro_rms", "gyro_max") for x in hit[0]["top"])


def test_without_a_model_the_status_says_so():
    last = run(seed=1)[-1][1]["analysis"]["anomaly"]
    assert last["status"] == "no_model" and last["score"] is None


def test_health_drops_with_a_critical_alert():
    p = Pipeline(model_path=None)
    good = p.handle_datagram(next(syn.flight_lines())[1].encode(), 1, 0.0)
    assert good["analysis"]["health"]["score"] == 100
    low = "1,100,0,0,9.81,0,0,0,30,91150,55,12.9237,77.4989,880,0,11,1,3.0\n"
    for i in range(5):
        msg = p.handle_datagram(low.replace("1,100", f"{i + 1},{100 * (i + 1)}").encode(), 2 + i, 0.1 * (i + 1))
    assert msg["analysis"]["health"]["score"] <= 60
