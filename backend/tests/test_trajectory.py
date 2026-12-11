"""Tests for backend/app/trajectory.py, using the made-up flight in synthetic.py."""
import math

from backend.app.pipeline import Pipeline
from backend.tests import synthetic as syn


def run(**kw):
    """Feed a whole synthetic flight through the pipeline. Returns [(t, message), ...]."""
    p = Pipeline()
    out = []
    for t, line in syn.flight_lines(**kw):
        msg = p.handle_datagram(line.encode(), 1_000_000 + int(t * 1000), t)
        if msg is not None:
            out.append((t, msg))
    return out


def test_message_carries_traj():
    t, msg = run()[0]
    assert set(msg["traj"]) >= {"quality", "e_m", "n_m", "u_m", "dist_home_m", "pred", "pos_sigma_m"}


def test_zero_zero_position_is_not_a_home():
    p = Pipeline()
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
    climb = [(t, m["traj"]) for t, m in run(seed=5) if 15.0 <= t < 28.0]
    assert all(abs(c["u_m"] - syn.truth(t)[2]) < 2.5 for t, c in climb)
    assert abs(sum(c["v_u"] for t, c in climb) / len(climb) - 3.0) < 0.6


def test_a_drone_restart_starts_a_new_path():
    p = Pipeline()
    for t, line in syn.flight_lines():
        if t > 30:
            break
        p.handle_datagram(line.encode(), 1_000_000 + int(t * 1000), t)
    assert p.trajectory.origin is not None
    # the drone reboots: its clock starts again at 0 and seq at 0
    first = next(iter(syn.flight_lines()))[1]
    msg = p.handle_datagram(first.encode(), 2_000_000, 31.0)
    assert msg["traj"]["dist_flown_m"] == 0.0
