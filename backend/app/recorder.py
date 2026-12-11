"""Saves every VALID packet to data/raw/flight_<date>_<time>.csv, exactly as the ESP32 sent it (18 fields).

Why: this is the training data for the anomaly model (tools/train_anomaly.py) and it lets you replay a
flight through the backend later. The file is created when the first valid packet arrives, so starting
the backend without a drone leaves no empty files. data/raw/* is git-ignored (flight data stays local).
"""
import time
from pathlib import Path

HEADER = "seq,t_ms,ax,ay,az,gx,gy,gz,temp_c,press_pa,hum_pct,lat,lon,alt_gps_m,speed_mps,sats,fix,vbat_v"
FLUSH_EVERY = 10  # lines


class RawRecorder:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.path: Path | None = None
        self._f = None
        self._since_flush = 0

    def write(self, line: str):
        try:
            if self._f is None:
                self.directory.mkdir(parents=True, exist_ok=True)
                self.path = self.directory / time.strftime("flight_%Y%m%d_%H%M%S.csv")
                self._f = open(self.path, "w", encoding="utf-8", newline="\n")
                self._f.write(HEADER + "\n")
            self._f.write(line.strip() + "\n")
            self._since_flush += 1
            if self._since_flush >= FLUSH_EVERY:
                self._f.flush()
                self._since_flush = 0
        except OSError as exc:  # a full disk must never stop the live dashboard
            print(f"[RECORDER] Could not write: {exc}")

    def close(self):
        if self._f is not None:
            self._f.close()
            self._f = None
