# WebSocket Message (version 1): backend to dashboard

Last updated: 22 Nov 2026
Status: **AGREED**
Used by: backend (sends), dashboard (receives)

## What this is

After the backend checks and processes each packet, it sends one JSON message to the browser. The dashboard listens and updates the numbers, graphs, map and alerts. This file is the agreement between whoever writes the backend and whoever writes the dashboard.

## Connection

- Address: `ws://localhost:8000/ws`
- The backend sends one `telemetry` message for every valid packet, about 10 per second.
- If the connection closes, the dashboard shows "Backend disconnected" and tries again every few seconds.

## The telemetry message

Example, in the circling phase with the battery getting low:

```json
{
  "type": "telemetry",
  "version": 1,
  "seq": 812,
  "t_ms": 81200,
  "rx_unix_ms": 1795256130123,
  "vbat_v": 3.46,
  "lat": 12.923912,
  "lon": 77.499204,
  "fix": 1,
  "sats": 11,
  "speed_mps": 6.7,
  "alt_rel_m": 80.2,
  "vspeed_mps": 0.1,
  "roll_deg": 3.2,
  "pitch_deg": -1.4,
  "heading_deg": 215.0,
  "heading_valid": true,
  "accel_total_g": 1.02,
  "temp_c": 34.1,
  "packets_lost": 0,
  "packets_invalid": 0,
  "alerts": [
    {
      "parameter": "battery_voltage",
      "severity": "WARNING",
      "message": "Battery voltage low",
      "since_unix_ms": 1795256128900,
      "value": 3.46
    }
  ],
  "traj": { "quality": "gps", "e_m": -41.2, "n_m": 12.8, "u_m": 80.1, "...": "see The traj object" },
  "raw": ["812", "81200", "0.02", "-0.05", "9.81", "0.1", "-0.2", "0.0", "34.1", "90289", "58.2",
          "12.923912", "77.499204", "960.0", "6.7", "11", "1", "3.46"]
}
```

## The fields

| Field | Unit | Meaning | Can be `null`? |
| --- | --- | --- | --- |
| `type` | text | Always `"telemetry"` for this message | No |
| `version` | number | Message format version, 1 for now | No |
| `seq` | count | Packet id from the drone | No |
| `t_ms` | ms | Drone time since it started | No |
| `rx_unix_ms` | ms | Laptop clock time when the packet arrived (Unix time) | No |
| `vbat_v` | V | Battery voltage | No |
| `lat`, `lon` | degrees | Position. Last known value when `fix` is 0 | No |
| `fix` | 0 or 1 | GPS fix | No |
| `sats` | count | GPS satellites in use | No |
| `speed_mps` | m/s | Ground speed. Last known value when `fix` is 0 | No |
| `alt_rel_m` | m | Height above the starting point, from pressure | Yes, until the ground level is set |
| `vspeed_mps` | m/s | Vertical speed. Positive is up, negative is down | Yes, at the very start |
| `roll_deg` | degrees | Roll angle. Positive = right wing down | No |
| `pitch_deg` | degrees | Pitch angle. Positive = nose up | No |
| `heading_deg` | degrees | Direction of travel over the ground, 0 to 360, 0 = north | Yes, until the first valid heading |
| `heading_valid` | true/false | `true` if `heading_deg` is up to date | No |
| `accel_total_g` | g | Total acceleration. About 1.0 at rest | No |
| `temp_c` | °C | Enclosure temperature | No |
| `packets_lost` | count | Total packets missed so far (from gaps in `seq`) | No |
| `packets_invalid` | count | Total bad packets thrown away so far | No |
| `alerts` | list | Alerts that are active right now. Empty list `[]` when all is fine | No |
| `traj` | object | Flight path in metres from home, see "The traj object" (added in version 1.1) | Yes, if the trajectory calculation failed (its fields can also be `null`) |
| `raw` | list of text | The 18 packet fields exactly as the drone sent them, in packet order, as text (added in version 1.1). The RAW DATA tab shows this | No |
| `analysis` | object | Flight phase, anomaly score, battery estimate, health, see "The analysis object" | No (its fields can be `null`) |

## Relative altitude

`alt_rel_m` is measured from the ground level the backend works out from its first few seconds of data. If the backend starts after takeoff (or the simulator starts in the air with `--start-at`), that zero is wrong and the height will be wrong by the same amount. A "reset zero" button can be added later.

## Heading

`heading_deg` is the direction the drone is **travelling**, worked out from GPS. It is not where the nose points.

- When `heading_valid` is `true`, show the number.
- When `heading_valid` is `false` (not moving, or no GPS fix), `heading_deg` holds the last good value. Grey it out or show `--`.
- Label it "Heading (GPS)", not "Yaw".
- It changes about once per second, because the GPS gives a new position about once per second.

## GPS values update slowly

Messages arrive about 10 times per second, but the GPS (NEO-7M) gives a new position about once per second. So `lat`, `lon`, `speed_mps`, `sats` and `fix` stay the same for about 10 messages in a row. That is normal. The map marker will move in small jumps once per second, and the dashboard should not treat the repeats as an error.

## When `fix` is 0

The position, ground speed and heading are old. The dashboard greys them out, and the map marker should look different (for example faded) so nobody trusts it.

## Alerts

Each item in `alerts` has:

| Field | Meaning |
| --- | --- |
| `parameter` | What is wrong, one of the names below |
| `severity` | `"INFO"`, `"WARNING"` or `"CRITICAL"` |
| `message` | Short text to show the user |
| `since_unix_ms` | Laptop clock time when the alert started |
| `value` | The value that caused it |

Parameter names:

| `parameter` | What it checks |
| --- | --- |
| `battery_voltage` | Battery too low |
| `tilt` | Roll or pitch too large |
| `total_acceleration` | Too many g |
| `descent_rate` | Falling too fast |
| `enclosure_temperature` | Too hot inside |
| `gps_satellites` | Too few satellites, or no fix |
| `link` | Packets arriving late |

An alert stays in the list until the value has recovered past a margin, so alerts do not flicker on and off. The limits live in `config/thresholds.yaml`, not in this file.

The dashboard replaces its whole alert list with the `alerts` from the newest message, whichever type it is. It shows CRITICAL alerts first.

## The link message

When no packet has arrived for more than 0.5 s there are no telemetry messages, so the backend sends this message every 0.5 s until packets come back:

```json
{
  "type": "link",
  "since_last_packet_s": 2.4,
  "alerts": [
    {
      "parameter": "link",
      "severity": "CRITICAL",
      "message": "No packets for 2.4 s",
      "since_unix_ms": 1795256127600,
      "value": 2.4
    }
  ]
}
```

Its `alerts` list holds every alert still active (the last known ones plus the `link` alert), so nothing disappears from the dashboard while the drone is silent. The dashboard also shows "No data" and the time since the last packet.

## The history message

When a page connects (or is refreshed), the backend first sends the recent past, so the graphs are not empty. It sends this once, before any live message:

```json
{
  "type": "history",
  "version": 1,
  "messages": [ { "type": "telemetry", "...": "..." }, { "type": "telemetry", "...": "..." } ]
}
```

- `messages` holds the last telemetry messages the backend has seen (up to about 10 minutes), oldest first. Each one is a normal `telemetry` message.
- The dashboard handles each one as if it had just arrived. If a message is older than one it already has, it skips it.
- If packets are missing at that moment, a `link` message follows right after the history.

## Other things the backend serves

| Address | What it is |
| --- | --- |
| `/` | The dashboard page |
| `/api/thresholds` | The limits from `config/thresholds.yaml` as JSON, exactly as the alert engine uses them. The graphs draw their warning and critical zones from this, so the limits live in one place only |
| `POST /api/thresholds` | Changes the limits. Send only what changes, for example `{"tilt": {"warning_above": 40, "critical_above": 65}}`. Everything is checked first (numbers only, critical on the right side of warning, hysteresis not negative); a bad value gives status 400 and `{"error": "..."}` and nothing is changed. On success the new limits work at once, are saved to `config/thresholds.yaml`, and the full limits are returned. The LIMITS tab uses this |
| `/api/map-config` | `{"google_maps_key": "..."}` or `null`. The team's own Google Maps key, read from the `GOOGLE_MAPS_API_KEY` environment variable or `config/google_maps_key.txt` (never committed). The MAP tab only offers Google when a key exists |

## The traj object (added in version 1.1)

Worked out on the laptop by `backend/app/trajectory.py` from the normal 18-field packet. Needs no firmware change.
Position is in metres east (`e_m`) and north (`n_m`) of the first GPS fix ("home"). Heights are relative to the starting point.
When the drone restarts (its `t_ms` goes back by more than 2 s) the path starts again with a new home.

| Field | Unit | Meaning | Can be `null`? |
| --- | --- | --- | --- |
| `quality` | text | `"gps"` (corrected by GPS in the last 2.5 s), `"predicted"` (no recent GPS, the position is extrapolated), `"no_origin"` (no home yet) | No |
| `e_m`, `n_m` | m | Filtered position east / north of home | Yes, until the first GPS fix |
| `u_m` | m | Height: barometer fused with vertical acceleration | Yes, until the ground level is set |
| `v_e`, `v_n`, `v_u` | m/s | Velocity east / north / up | Yes (same as the position they belong to) |
| `gs_mps`, `speed3d_mps` | m/s | Speed over ground, and 3D speed | Yes |
| `course_deg` | degrees | Direction of travel, 0 = north. `null` when slower than 1 m/s | Yes |
| `turn_rate_dps` | °/s | Turn rate about the vertical, clockwise positive | No |
| `dist_flown_m` | m | Horizontal distance flown (from GPS speed) | No |
| `dist_home_m`, `home_bearing_deg` | m, degrees | Distance to home, and the compass direction to fly to get there | Yes |
| `glide_ratio` | ratio | Ground speed / sink rate while descending | Yes |
| `pos_sigma_m` | m | Rough 1-sigma position uncertainty. Grows while there is no GPS fix | Yes |
| `gps_age_s` | s | Seconds since the last GPS correction | Yes |
| `home` | object | `{lat, lon}` of home | Yes |
| `pred` | object | Straight-line prediction: `horizon_s`, `e_m`, `n_m`, `u_m`, `lat`, `lon`, and `impact` (`t_s`, `e_m`, `n_m`, `lat`, `lon`) while descending, else `null` | Yes |

There is no magnetometer, so the nose direction (yaw) is not known. `course_deg` is the direction of travel, like `heading_deg`.

## The analysis object (added in version 1.2)

Worked out by `backend/app/analysis.py`.

| Field | Meaning |
| --- | --- |
| `phase` | `UNKNOWN`, `GROUND`, `CLIMB`, `CRUISE`, `HOVER`, `DESCENT` or `LANDING` (rules on height, climb rate and speed) |
| `phase_since_s` | Seconds in this phase |
| `anomaly` | `{status, score, level, top}`. `status` is `"no_model"` until a model is trained (`tools/train_anomaly.py`), then `"ok"`. `score` 0 = typical, 1 = edge of the training flights. `level` is `OK`, `UNUSUAL` or `ANOMALOUS`. `top` lists the 3 features that deviate most |
| `battery` | `{status, slope_v_per_min, eta_warn_s, eta_crit_s}`. `status` is `collecting`, `flat` (no change: divider not wired or placeholder), `stable` or `ok`. The estimate is a straight-line extrapolation: rough |
| `rth` | `{time_s, margin_s}`: time to fly home and land at the current cruise speed, and the battery time left past that (negative = return now) |
| `health` | `{score, label}`: 100 minus 40 per CRITICAL alert, 15 per WARNING, 20 for ANOMALOUS or 8 for UNUSUAL. `GOOD` at 80+, `CHECK` at 50+, else `POOR` |

## More things the backend serves (added in version 1.2)

| Address | What it is |
| --- | --- |
| `/api/summary` | Max height / speed / g / tilt, distance flown, farthest from home, lowest battery, flight time, anomaly model status, and a timeline of events (phase changes, alert onsets, anomaly level changes) |

The backend also saves every valid packet to `data/raw/flight_<date>_<time>.csv` (18-field lines, git-ignored). That is the training data for the anomaly model.

## Rules

1. Every message has a `type`. The dashboard ignores types and fields it does not know, so new things can be added safely.
2. Do not rename or remove a field without telling the other person first. Adding a field is fine.
3. `null` means "not known yet". Show `--`, never `0`.
4. If a change would break the dashboard, increase `version` and add a line to the change log.
5. Units are fixed as shown in the table.

## Later ideas (not part of version 1)

- A history of past alerts as a new message type.
- A replay mode flag, once post-flight replay exists.
- A "reset zero" button for relative altitude.

## Change log

| Version | Date | Change |
| --- | --- | --- |
| 1 | 21 Nov 2026 | First version, including `heading_deg`, `heading_valid` and the `link` message |
| 1 | 21 Nov 2026 | GPS module is now the NEO-7M. Added the note that GPS values update about once per second. Fields unchanged |
| 1 | 22 Nov 2026 | Added the `history` message (sent once when a page connects) and the `/api/thresholds` address. Nothing existing changed |
| 1 | 24 Nov 2026 | Added the `/api/map-config` address (Google Maps key for the MAP tab). Nothing existing changed |
| 1.1 | 10 Dec 2026 | Added `traj` and `raw` to the telemetry message and `POST /api/thresholds`. Nothing existing changed; `version` stays 1 because the dashboard ignores fields it does not know |
| 1.2 | 11 Dec 2026 | Added the `analysis` object to the telemetry message and `GET /api/summary`. Nothing existing changed; `version` stays 1 |
