"""A made-up flight that follows docs/packet-format.md, so the trajectory and analysis code can be tested
without hardware: 10 s on the ground, climb to 60 m, a clockwise circle, a descent, 10 s on the ground."""
import math
import random

R_EARTH = 6_371_008.8
LAT0, LON0 = 12.923700, 77.498900
BASE_PRESS = 91150.0
CIRCLE_R = 80.0
CIRCLE_V = 6.0
OMEGA = CIRCLE_V / CIRCLE_R               # rad/s, clockwise seen from above
CLIMB_END, CIRCLE_END, DESCENT_END = 30.0, 90.0, 120.0   # seconds; ground until 10 s, then climb at 3 m/s
TOTAL_S = 130.0


def truth(t):
    """(east m, north m, height m, ground speed m/s) at flight time t."""
    if t < 10.0:
        return 0.0, 0.0, 0.0, 0.0
    if t < CLIMB_END:
        return 0.0, 0.0, 3.0 * (t - 10.0), 0.0
    if t < CIRCLE_END:
        a = OMEGA * (t - CLIMB_END)
        return CIRCLE_R * (1 - math.cos(a)), CIRCLE_R * math.sin(a), 60.0, CIRCLE_V
    a = OMEGA * (CIRCLE_END - CLIMB_END)
    e, n = CIRCLE_R * (1 - math.cos(a)), CIRCLE_R * math.sin(a)
    if t < DESCENT_END:
        return e, n, 60.0 - 2.0 * (t - CIRCLE_END), 0.0
    return e, n, 0.0, 0.0


def to_latlon(e, n):
    return LAT0 + math.degrees(n / R_EARTH), LON0 + math.degrees(e / (R_EARTH * math.cos(math.radians(LAT0))))


def flight_lines(seed=1, fault=None, vbat_drop_v_per_min=0.0, no_fix=None, hz=10):
    """Yields (t_seconds, packet_line). fault="vibration" shakes the sensors from 55 s to 70 s.
    no_fix=(t0, t1) sends fix=0 (repeating the last position) in that time range."""
    rng = random.Random(seed)
    last = {"lat": 0.0, "lon": 0.0, "speed": 0.0, "sec": -1}
    seq = 0
    for k in range(int(TOTAL_S * hz)):
        t = k / hz
        e, n, h, gs = truth(t)
        in_circle = CLIMB_END <= t < CIRCLE_END
        fixed = not (no_fix and no_fix[0] <= t < no_fix[1])
        if fixed and int(t) != last["sec"]:      # the GPS gives a new position once per second
            last["sec"] = int(t)
            last["lat"], last["lon"] = to_latlon(e + rng.gauss(0, 1.5), n + rng.gauss(0, 1.5))
            last["speed"] = max(0.0, gs + rng.gauss(0, 0.15))
        lat, lon, speed = (last["lat"], last["lon"], last["speed"]) if last["sec"] >= 0 else (0.0, 0.0, 0.0)
        fix = 1 if (fixed and last["sec"] >= 0) else 0

        shake = fault == "vibration" and 55.0 <= t < 70.0
        ax, ay, az = rng.gauss(0, 0.05), rng.gauss(0, 0.05), 9.81 + rng.gauss(0, 0.05)
        gx, gy = rng.gauss(0, 0.3), rng.gauss(0, 0.3)
        gz = rng.gauss(0, 0.3) + (-math.degrees(OMEGA) if in_circle else 0.0)   # gz + = nose left, so a right turn is negative
        if shake:
            ax, ay, az = ax + rng.gauss(0, 3), ay + rng.gauss(0, 3), az + rng.gauss(0, 3)
            gx, gy, gz = gx + rng.gauss(0, 15), gy + rng.gauss(0, 15), gz + rng.gauss(0, 15)
        press = BASE_PRESS * (1 - 2.25577e-5 * h) ** 5.25588 + rng.gauss(0, 3)
        vbat = 4.10 - vbat_drop_v_per_min * (t / 60.0)
        line = (f"{seq},{int(t * 1000)},{ax:.2f},{ay:.2f},{az:.2f},{gx:.1f},{gy:.1f},{gz:.1f},"
                f"{30.0 + t * 0.01:.1f},{press:.0f},55.0,{lat:.6f},{lon:.6f},{880 + h:.1f},{speed:.1f},"
                f"{11 if fix else 3},{fix},{vbat:.2f}\n")
        seq += 1
        yield t, line
