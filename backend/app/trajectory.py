"""Flight path and trajectory, worked out on the laptop from the normal 18-field packet.

What it does (all numbers are NEW fields in the telemetry message, under the key "traj"):
  - Turns GPS lat/lon into metres east (E) and north (N) of the first GPS fix ("home").
  - Horizontal Kalman filter, state [E, N, vE, vN]. It predicts at every packet (10 Hz) and
    corrects only when a NEW GPS position arrives (about 1 Hz). While the GPS has no fix it just
    keeps predicting, and the uncertainty (pos_sigma_m) grows, so nobody trusts it.
  - Vertical Kalman filter, state [height, vertical speed]. The barometer height corrects it, and
    the accelerometer (turned into "straight up" with roll and pitch) smooths it between samples.
  - Derived values: speed over ground, 3D speed, course, turn rate, distance flown, distance and
    direction back home, glide ratio, and a straight-line prediction (where the drone will be in
    10 s, and where and when it reaches the ground if it is descending).

What it can NOT do (be honest about this in the report):
  - There is no magnetometer, so the nose direction (yaw) is unknown. Course comes from GPS.
  - Accelerometer-only dead reckoning drifts within seconds, so the accelerometer is never
    integrated into a horizontal position. GPS is the only horizontal position source.
  - The prediction is "keep going the way you are going", not a model of what the pilot will do.

It needs no firmware change: it only uses fields that are already in docs/packet-format.md.
"""
import math

import numpy as np

from backend.app.parser import Packet

R_EARTH_M = 6_371_008.8
G = 9.81

# ---- tuning (metres, seconds). Change these after you have real flight data ----
GPS_POS_SIGMA_M = 3.0         # NEO-7M typical horizontal error
GPS_VEL_SIGMA_MPS = 1.0       # speed / course noise
ACCEL_SIGMA_H = 1.5           # how much the velocity may change on its own, m/s^2 (manoeuvring)
BARO_SIGMA_M = 0.6            # noise of the (already smoothed) barometer height
ACCEL_SIGMA_V = 0.8           # vertical acceleration noise, m/s^2
MOVING_MPS = 0.5              # below this the drone counts as standing still (distance, course)
PREDICT_HORIZON_S = 10.0
GPS_FRESH_S = 2.5             # a GPS correction newer than this = quality "gps"
MAX_DT_S = 0.5


def _bearing_deg(de: float, dn: float) -> float:
    return (math.degrees(math.atan2(de, dn)) + 360.0) % 360.0


class TrajectoryEstimator:
    def __init__(self):
        self.reset()

    def reset(self):
        self.origin: tuple[float, float] | None = None   # (lat, lon) of "home"
        self._xh: np.ndarray | None = None               # [E, N, vE, vN]
        self._ph: np.ndarray | None = None
        self._xv: np.ndarray | None = None               # [height, vertical speed]
        self._pv: np.ndarray | None = None
        self._prev_t_ms: int | None = None
        self._last_gps: tuple[float, float] | None = None
        self._last_gps_t_ms: int | None = None
        self.dist_flown_m = 0.0
        self._turn_rate = 0.0

    # ---------- small Kalman helpers ----------
    @staticmethod
    def _correct(x, P, z, H, R):
        y = z - H @ x
        S = H @ P @ H.T + R
        K = P @ H.T @ np.linalg.inv(S)
        x = x + K @ y
        P = (np.eye(len(x)) - K @ H) @ P
        return x, (P + P.T) / 2.0   # keep P symmetric

    def _to_en(self, lat: float, lon: float) -> tuple[float, float]:
        lat0, lon0 = self.origin
        e = math.radians(lon - lon0) * R_EARTH_M * math.cos(math.radians(lat0))
        n = math.radians(lat - lat0) * R_EARTH_M
        return e, n

    def to_latlon(self, e: float, n: float) -> tuple[float, float]:
        lat0, lon0 = self.origin
        lat = lat0 + math.degrees(n / R_EARTH_M)
        lon = lon0 + math.degrees(e / (R_EARTH_M * math.cos(math.radians(lat0))))
        return lat, lon

    # ---------- one packet in, one "traj" dict out ----------
    def update(self, pkt: Packet, telem: dict) -> dict:
        if self._prev_t_ms is None:
            dt = 0.1
        else:
            dt = max(0.0, min((pkt.t_ms - self._prev_t_ms) / 1000.0, MAX_DT_S))
        self._prev_t_ms = pkt.t_ms

        roll = math.radians(telem["roll_deg"])
        pitch = math.radians(telem["pitch_deg"])

        # -- vertical: height above the starting point, fused with "straight up" acceleration --
        # Packet axes: gravity gives ax = g*sin(pitch), ay = g*sin(roll)*cos(pitch), az = g*cos(roll)*cos(pitch),
        # so this sum is 9.81 at rest at any tilt and the 9.81 is taken off to leave real vertical acceleration.
        a_up = (pkt.ax * math.sin(pitch)
                + pkt.ay * math.sin(roll) * math.cos(pitch)
                + pkt.az * math.cos(roll) * math.cos(pitch)) - G
        alt = telem["alt_rel_m"]
        if alt is not None:
            if self._xv is None:
                self._xv = np.array([alt, 0.0])
                self._pv = np.diag([1.0, 4.0])
            else:
                F = np.array([[1.0, dt], [0.0, 1.0]])
                B = np.array([0.5 * dt * dt, dt])
                q = ACCEL_SIGMA_V ** 2
                Q = q * np.array([[dt ** 4 / 4, dt ** 3 / 2], [dt ** 3 / 2, dt ** 2]])
                self._xv = F @ self._xv + B * a_up
                self._pv = F @ self._pv @ F.T + Q
                self._xv, self._pv = self._correct(
                    self._xv, self._pv, np.array([alt]), np.array([[1.0, 0.0]]), np.array([[BARO_SIGMA_M ** 2]]))

        # -- horizontal: GPS position and velocity, predicted in between --
        have_fix = pkt.fix == 1 and not (pkt.lat == 0.0 and pkt.lon == 0.0)  # 0,0 = "no position yet" (see packet doc)
        used_gps = False
        if self.origin is None:
            if have_fix:
                self.origin = (pkt.lat, pkt.lon)
                self._xh = np.zeros(4)
                self._ph = np.diag([GPS_POS_SIGMA_M ** 2, GPS_POS_SIGMA_M ** 2, 4.0, 4.0])
                self._last_gps = (pkt.lat, pkt.lon)
                self._last_gps_t_ms = pkt.t_ms
                used_gps = True
        else:
            F = np.eye(4)
            F[0, 2] = F[1, 3] = dt
            Q = np.zeros((4, 4))
            q = ACCEL_SIGMA_H ** 2
            for i in (0, 1):
                Q[i, i] = q * dt ** 4 / 4
                Q[i, i + 2] = Q[i + 2, i] = q * dt ** 3 / 2
                Q[i + 2, i + 2] = q * dt ** 2
            self._xh = F @ self._xh
            self._ph = F @ self._ph @ F.T + Q

            # The GPS repeats its last position for ~10 packets. Only a CHANGED position is a new measurement.
            if have_fix and (pkt.lat, pkt.lon) != self._last_gps:
                e, n = self._to_en(pkt.lat, pkt.lon)
                z = [e, n]
                H = [[1, 0, 0, 0], [0, 1, 0, 0]]
                r = [GPS_POS_SIGMA_M ** 2, GPS_POS_SIGMA_M ** 2]
                if pkt.speed_mps <= 1.0:                       # standing still: velocity is about zero
                    z += [0.0, 0.0]
                    H += [[0, 0, 1, 0], [0, 0, 0, 1]]
                    r += [GPS_VEL_SIGMA_MPS ** 2] * 2
                elif telem["heading_valid"] and telem["heading_deg"] is not None:
                    h = math.radians(telem["heading_deg"])      # GPS course from the processor
                    z += [pkt.speed_mps * math.sin(h), pkt.speed_mps * math.cos(h)]
                    H += [[0, 0, 1, 0], [0, 0, 0, 1]]
                    r += [GPS_VEL_SIGMA_MPS ** 2] * 2
                self._xh, self._ph = self._correct(
                    self._xh, self._ph, np.array(z, dtype=float), np.array(H, dtype=float), np.diag(r))
                self._last_gps = (pkt.lat, pkt.lon)
                self._last_gps_t_ms = pkt.t_ms
                used_gps = True

        return self._report(pkt, telem, roll, pitch, dt, have_fix, used_gps)

    # ---------- build the output ----------
    def _report(self, pkt, telem, roll, pitch, dt, have_fix, used_gps) -> dict:
        out = {
            "quality": "no_origin",
            "e_m": None, "n_m": None, "u_m": None,
            "v_e": None, "v_n": None, "v_u": None,
            "gs_mps": None, "speed3d_mps": None, "course_deg": None, "turn_rate_dps": None,
            "dist_flown_m": round(self.dist_flown_m, 1),
            "dist_home_m": None, "home_bearing_deg": None, "glide_ratio": None,
            "pos_sigma_m": None, "gps_age_s": None,
            "home": None, "pred": None,
        }

        # turn rate about the vertical (clockwise = positive), from the gyro and the attitude.
        # Packet gyro -> aerospace rates: q (nose up) = -gy, r (nose right) = -gz.
        cp = math.cos(pitch)
        if abs(cp) > 0.2:
            rate = ((-pkt.gy) * math.sin(roll) + (-pkt.gz) * math.cos(roll)) / cp
            self._turn_rate = 0.7 * self._turn_rate + 0.3 * rate
        out["turn_rate_dps"] = round(self._turn_rate, 1)

        if self._xv is not None:
            out["u_m"] = round(float(self._xv[0]), 2)
            out["v_u"] = round(float(self._xv[1]), 2)

        if self.origin is None:
            return out

        e, n, ve, vn = (float(v) for v in self._xh)
        gs = math.hypot(ve, vn)
        # Distance flown uses the GPS Doppler speed (accurate to about 0.1 m/s). The filter's own speed is a little
        # low in turns, because it averages velocity vectors that point in different directions.
        v_dist = pkt.speed_mps if have_fix else gs
        if v_dist > MOVING_MPS:
            self.dist_flown_m += v_dist * dt
        age = None if self._last_gps_t_ms is None else max(0.0, (pkt.t_ms - self._last_gps_t_ms) / 1000.0)
        fresh = age is not None and age <= GPS_FRESH_S and have_fix

        out.update({
            "quality": "gps" if fresh else "predicted",
            "e_m": round(e, 2), "n_m": round(n, 2),
            "v_e": round(ve, 2), "v_n": round(vn, 2),
            "gs_mps": round(gs, 2),
            "course_deg": round(_bearing_deg(ve, vn), 1) if gs > 1.0 else None,
            "dist_flown_m": round(self.dist_flown_m, 1),
            "dist_home_m": round(math.hypot(e, n), 1),
            "home_bearing_deg": round(_bearing_deg(-e, -n), 1) if math.hypot(e, n) > 1.0 else None,
            "pos_sigma_m": round(math.sqrt(float(self._ph[0, 0] + self._ph[1, 1])), 1),
            "gps_age_s": None if age is None else round(age, 1),
            "home": {"lat": self.origin[0], "lon": self.origin[1]},
        })
        if out["u_m"] is not None:
            out["speed3d_mps"] = round(math.hypot(gs, out["v_u"]), 2)
            if out["v_u"] < -0.5 and gs > 1.0:
                out["glide_ratio"] = round(gs / -out["v_u"], 1)
            out["pred"] = self._predict(e, n, ve, vn, out["u_m"], out["v_u"])
        return out

    def _predict(self, e, n, ve, vn, u, vu) -> dict:
        """Straight-line prediction. u is clamped at the ground (0 m = where the flight started)."""
        h = PREDICT_HORIZON_S
        ue = max(0.0, u + vu * h)
        lat, lon = self.to_latlon(e + ve * h, n + vn * h)
        pred = {"horizon_s": h, "e_m": round(e + ve * h, 1), "n_m": round(n + vn * h, 1),
                "u_m": round(ue, 1), "lat": round(lat, 6), "lon": round(lon, 6), "impact": None}
        if vu < -0.5 and u > 1.0:
            t = u / -vu                                        # time until height 0 at the present descent rate
            ie, i_n = e + ve * t, n + vn * t
            ilat, ilon = self.to_latlon(ie, i_n)
            pred["impact"] = {"t_s": round(t, 1), "e_m": round(ie, 1), "n_m": round(i_n, 1),
                              "lat": round(ilat, 6), "lon": round(ilon, 6)}
        return pred
