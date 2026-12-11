"""Tests for backend/app/limits.py and POST /api/thresholds (the LIMITS tab)."""
import shutil

import yaml
from fastapi.testclient import TestClient

from backend.app.limits import apply_update, check_update
from backend.app.main import create_app
from backend.app.pipeline import CONFIG_PATH
from backend.tests.test_server import free_udp_port


def cfg():
    return yaml.safe_load(open(CONFIG_PATH, encoding="utf-8"))


def test_a_good_change_is_accepted():
    new, err = check_update(cfg(), {"battery_voltage": {"warning_below": 3.6, "critical_below": 3.4}})
    assert err is None and new == {"battery_voltage": {"warning_below": 3.6, "critical_below": 3.4}}


def test_text_that_is_not_a_number_is_refused():
    _, err = check_update(cfg(), {"tilt": {"warning_above": "abc"}})
    assert err and "number" in err
    _, err = check_update(cfg(), {"tilt": {"warning_above": float("nan")}})
    assert err


def test_critical_on_the_wrong_side_of_warning_is_refused():
    _, err = check_update(cfg(), {"tilt": {"critical_above": 30}})          # warning is 45
    assert err and "critical" in err
    _, err = check_update(cfg(), {"battery_voltage": {"critical_below": 3.9}})  # warning is 3.5
    assert err and "critical" in err


def test_unknown_names_and_negative_hysteresis_are_refused():
    assert check_update(cfg(), {"nonsense": {"x": 1}})[1]
    assert check_update(cfg(), {"tilt": {"nonsense": 1}})[1]
    assert check_update(cfg(), {"tilt": {"hysteresis": -1}})[1]
    assert check_update(cfg(), {"link": {"warning_above_s": 0}})[1]
    assert check_update(cfg(), {})[1]


def test_satellites_stay_whole_numbers():
    new, err = check_update(cfg(), {"gps_satellites": {"warning_below": 9.0}})
    assert err is None and isinstance(new["gps_satellites"]["warning_below"], int)


def test_nothing_changes_when_any_one_value_is_bad(tmp_path):
    path = tmp_path / "t.yaml"
    shutil.copy(CONFIG_PATH, path)
    with TestClient(create_app(udp_port=free_udp_port(), config_path=path)) as client:
        before = client.get("/api/thresholds").json()
        r = client.post("/api/thresholds", json={"tilt": {"warning_above": 50}, "battery_voltage": {"critical_below": 9}})
        assert r.status_code == 400 and "error" in r.json()
        assert client.get("/api/thresholds").json() == before
    assert yaml.safe_load(open(path)) == before


def test_saving_changes_the_running_engine_and_the_file(tmp_path):
    path = tmp_path / "t.yaml"
    shutil.copy(CONFIG_PATH, path)
    with TestClient(create_app(udp_port=free_udp_port(), config_path=path)) as client:
        r = client.post("/api/thresholds", json={"tilt": {"warning_above": 40.0, "critical_above": 65.0}})
        assert r.status_code == 200
        assert client.get("/api/thresholds").json()["tilt"]["warning_above"] == 40.0
        assert client.app.state.pipeline.anomaly.cfg["tilt"]["critical_above"] == 65.0
    saved = yaml.safe_load(open(path))
    assert saved["tilt"]["warning_above"] == 40.0 and saved["persist_samples"] == 3
    assert not (tmp_path / "t.yaml.tmp").exists()


def test_the_real_threshold_file_is_untouched_by_these_tests():
    assert cfg()["tilt"]["warning_above"] == 45.0
