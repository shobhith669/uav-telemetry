"""Tests for backend/app/recorder.py and the recording / restart behaviour of the pipeline."""
from backend.app.pipeline import Pipeline
from backend.app.recorder import HEADER
from backend.tests import synthetic as syn


def test_valid_packets_are_saved_and_bad_ones_are_not(tmp_path):
    p = Pipeline(record_dir=tmp_path, model_path=None)
    lines = [l for _, l in list(syn.flight_lines(seed=1))[:30]]
    for i, line in enumerate(lines):
        p.handle_datagram(line.encode(), 1_000_000 + i * 100, i * 0.1)
    p.handle_datagram(b"this is not a packet", 1_010_000, 3.0)
    p.close()
    files = list(tmp_path.glob("flight_*.csv"))
    assert len(files) == 1
    saved = files[0].read_text(encoding="utf-8").splitlines()
    assert saved[0] == HEADER
    assert len(saved) == 1 + 30                      # header + the 30 good packets, not the bad one
    assert saved[1] == lines[0].strip()              # exactly as the drone sent it


def test_no_recorder_means_no_files(tmp_path):
    p = Pipeline(model_path=None)                    # the default: tests and tools never write files
    p.handle_datagram(next(syn.flight_lines())[1].encode(), 1, 0.0)
    assert p.recorder is None and not list(tmp_path.iterdir())


def test_restart_clears_the_analysis_too():
    p = Pipeline(model_path=None)
    flight = list(syn.flight_lines(seed=1))
    for t, line in flight[:400]:
        p.handle_datagram(line.encode(), 1_000_000 + int(t * 1000), t)
    before = p.summary()
    assert before["max_alt_m"] > 5.0 and before["events"]
    # the first packet of the same flight again, but with the clock back at the start: the drone was restarted
    first = flight[0][1].strip().split(",")
    first[0], first[1] = "0", "100"
    p.handle_datagram((",".join(first) + "\n").encode(), 2_000_000, 100.0)
    after = p.summary()
    # the old flight's timeline, flight time and phase are gone (the height itself settles over about a second,
    # because the barometer height is smoothed, so it is not checked here)
    assert after["events"] == [] and after["flight_time_s"] is None and after["phase"] == "UNKNOWN"
