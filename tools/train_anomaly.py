"""Train the flight anomaly model from recorded flights.

1. Fly (or run the simulator with --no-faults) with the backend running. It saves every valid packet to
   data/raw/flight_<date>_<time>.csv.
2. From the project folder:
       python -m tools.train_anomaly data/raw/flight_*.csv
3. Restart the backend. The dashboard's ANALYSIS tab now shows an anomaly score.

Train only on NORMAL flights. The model learns what normal looks like; anything far from that scores high.
Aim for at least a few flights (several hundred seconds in total) before trusting the score, and retrain whenever
the airframe, motors or sensor mounting change. The features are in backend/app/analysis.py (FEATURES).
"""
import argparse
import glob
import sys
from pathlib import Path

import joblib
import numpy as np
from sklearn.ensemble import IsolationForest

from backend.app.analysis import FEATURE_FLOORS, FEATURES
from backend.app.pipeline import Pipeline

MIN_ROWS = 200        # windows (one every 0.5 s with the default step) = about 100 s of flight
DEFAULT_OUT = Path(__file__).resolve().parents[1] / "models" / "anomaly.joblib"


def collect_lines(lines, step: int = 5) -> list[list[float]]:
    """Replay packet lines through the real pipeline and return one feature row every `step` packets."""
    pipe = Pipeline(model_path=None)           # no model: only the features are wanted
    rows, good = [], 0
    for i, line in enumerate(lines):
        msg = pipe.handle_datagram(line.encode() if isinstance(line, str) else line, 1_000_000 + i * 100, i * 0.1)
        if msg is None:
            continue                           # header line or a bad packet
        good += 1
        f = pipe.analyzer.last_features
        if f is not None and good % step == 0:
            rows.append([f[k] for k in FEATURES])
    return rows


def train(rows: list[list[float]], seed: int = 0) -> dict:
    X = np.array(rows, dtype=float)
    mean = X.mean(axis=0)
    scale = np.maximum(X.std(axis=0), np.array([FEATURE_FLOORS[k] for k in FEATURES]))
    Z = (X - mean) / scale
    model = IsolationForest(n_estimators=200, max_samples=min(256, len(Z)), random_state=seed).fit(Z)
    raw = -model.score_samples(Z)
    lo, hi = float(np.percentile(raw, 50)), float(np.percentile(raw, 99.5))
    if hi - lo < 1e-3:
        hi = lo + 1e-3
    return {"model": model, "features": list(FEATURES), "mean": mean, "scale": scale, "lo": lo, "hi": hi,
            "trained_on": {"windows": int(len(X))}}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("files", nargs="+", help="recorded flights, e.g. data/raw/flight_*.csv")
    ap.add_argument("--out", default=str(DEFAULT_OUT), help="where to save the model (default models/anomaly.joblib)")
    ap.add_argument("--step", type=int, default=5, help="use one window every N packets (default 5)")
    args = ap.parse_args(argv)

    paths = [p for pattern in args.files for p in (glob.glob(pattern) or [pattern])]
    rows = []
    for p in paths:
        with open(p, "r", encoding="utf-8") as f:
            r = collect_lines(f, args.step)
        print(f"{p}: {len(r)} windows")
        rows += r
    if len(rows) < MIN_ROWS:
        sys.exit(f"Only {len(rows)} windows. Need at least {MIN_ROWS} (about 100 s of flight). Record more flights.")

    payload = train(rows)
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    joblib.dump(payload, args.out)
    print(f"Saved {args.out}  ({payload['trained_on']['windows']} windows, score range {payload['lo']:.3f}..{payload['hi']:.3f})")


if __name__ == "__main__":
    main()
