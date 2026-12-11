"""Tests for backend/app/trajectory.py, using the made-up flight in synthetic.py."""
import math

from backend.app.pipeline import Pipeline
from backend.tests import synthetic as syn


def run(**kw):
    """Feed a whole synthetic flight through the pipeline. Returns [(t, message), ...]."""
    p = Pipeline(model_path=None)
    out = []
    for i, (t, line) in enumerate(syn.flight_lines(**kw)):
        msg = p.handle_datagram(line.encode(), 1_000_000 + int(t * 1000), t)
        if msg is not None:
            out.append((t, msg))
    return out


def test_message_carries_traj_and_analysis():
    t, msg = run()[0]
    assert set(msg["traj"]) >= {"quality", "e_m", "n_m", "u_m", "dist_home_m", "pred", "pos_sigma_m"}
    assert msg["analysis"]["phase"] in ("UNKNOWN", "GROUND")


def test_zero_zero_position_is_not_a_home():
    p = Pipeline(model_path=None)
    line = "0,0,0.0,0.0,9.81,0,0,0,30,91150,55,0.000000,0.000000,0,0,0,0,4.0\n"
    msg = p.handle_datagram(line.encode(), 1, 0.0)
    assert msg["traj"]["quality"] == "no_origin" and msg["traj"]["e_m"] is None


def test_horizontal_track_follows_the_true_circle():
    errs = []
    for t, m in run(seed=3):
        if 40.0 <= t < syn.CIRCLE_END and m["traj"]["e_m"] is not None:
            e, n, _, _ = syn.truth(t)
            errs.append(math.hypot(m["traj"]["e_m"] - e, m["traj"]["n_m"] - n))
    rms = math.sqrt(sum(x * x for x in errs) / len(errs))
    assert rms < 4.0   # GPS noise alone is about 2 m per axis, and the GPS course lags a little in a turn


def test_turn_rate_is_positive_for_a_clockwise_turn():
    rates = [m["traj"]["turn_rate_dps"] for t, m in run(seed=2) if 45.0 <= t < 85.0]
    mean = sum(rates) / len(rates)
    assert abs(mean - math.degrees(syn.OMEGA)) < 1.0   # 6 m/s on an 80 m circle = 4.3 deg/s


def test_distance_flown_and_distance_home():
    msgs = run(seed=4)
    end_circle = [m for t, m in msgs if 89.0 <= t < 89.2][0]["traj"]
    assert abs(end_circle["dist_flown_m"] - syn.CIRCLE_V * 60.0) < 25.0
    e, n, _, _ = syn.truth(89.1)
    assert abs(end_circle["dist_home_m"] - math.hypot(e, n)) < 8.0


def test_height_and_vertical_speed_during_climb():
    climb = [m["traj"] for t, m in run(seed=5) if 15.0 <= t < 28.0]
    assert all(abs(c["u_m"] - syn.truth(t)[2]) < 2.5 for c, (t, _) in zip(climb, [(t, m) for t, m in run(seed=5) if 15.0 <= t < 28.0]))
    assert abs(sum(c["v_u"] for c in climb) / len(climb) - 3.0) < 0.6


def test_impact_prediction_while_descending():
    for t, m in run(seed=6):
        if 100.0 <= t < 100.1:
            imp = m["traj"]["pred"]["impact"]
            assert imp is not None
            assert abs(imp["t_s"] - syn.truth(t)[2] / 2.0) < 4.0   # about height / 2 m/s
            return
    raise AssertionError("no message at 100 s")


def test_no_fix_means_predicted_and_growing_uncertainty():
    msgs = run(seed=7, no_fix=(50.0, 60.0))
    before = [m["traj"] for t, m in msgs if 49.0 < t < 49.2][0]
    during = [m["traj"] for t, m in msgs if 59.0 < t < 59.2][0]
    after = [m["traj"] for t, m in msgs if 63.0 < t < 63.2][0]
    assert before["quality"] == "gps" and during["quality"] == "predicted" and after["quality"] == "gps"
    assert during["pos_sigma_m"] > before["pos_sigma_m"] * 2


def test_drone_restart_starts_a_new_path():
    p = Pipeline(model_path=None)
    for t, line in list(syn.flight_lines(seed=1))[:400]:
        p.handle_datagram(line.encode(), 1_000_000 + int(t * 1000), t)
    assert p.trajectory.origin is not None
    restart = "0,100,0.0,0.0,9.81,0,0,0,30,91150,55,12.930000,77.500000,880,0,11,1,4.0\n"
    msg = p.handle_datagram(restart.encode(), 2_000_000, 100.0)
    assert msg["traj"]["e_m"] == 0.0 and msg["traj"]["n_m"] == 0.0   # the new first fix is the new home


def test_message_is_plain_json():
    import json
    for t, m in run(seed=8)[::25]:
        json.dumps(m, allow_nan=False)   # no numpy types, no nan/inf
