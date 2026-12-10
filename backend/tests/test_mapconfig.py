"""Tests for backend/app/mapconfig.py: finding the Google Maps key safely."""
from backend.app.mapconfig import clean, load_google_key


def test_clean_removes_paste_mistakes():
    assert clean("  AIza-ok_123  ") == "AIza-ok_123"
    assert clean('"AIza-ok_123"') == "AIza-ok_123"
    assert clean("key=AIza-ok_123") == "AIza-ok_123"


def test_clean_rejects_things_that_are_not_a_key():
    assert clean("") is None
    assert clean(None) is None
    assert clean("two words") is None
    assert clean("abc&callback=evil") is None        # must never reach the script address
    assert clean("<script>") is None


def test_no_file_and_no_variable_means_no_key(tmp_path):
    assert load_google_key(tmp_path / "nope.txt", env={}) is None


def test_file_with_comments_and_blank_lines(tmp_path):
    f = tmp_path / "k.txt"
    f.write_text("\n# paste the key below\n\nAIzaFromFile\n", encoding="utf-8")
    assert load_google_key(f, env={}) == "AIzaFromFile"


def test_environment_variable_beats_the_file(tmp_path):
    f = tmp_path / "k.txt"
    f.write_text("AIzaFromFile", encoding="utf-8")
    assert load_google_key(f, env={"GOOGLE_MAPS_API_KEY": "AIzaFromEnv"}) == "AIzaFromEnv"


def test_a_bad_environment_value_falls_back_to_the_file(tmp_path):
    f = tmp_path / "k.txt"
    f.write_text("AIzaFromFile", encoding="utf-8")
    assert load_google_key(f, env={"GOOGLE_MAPS_API_KEY": "bad value!"}) == "AIzaFromFile"
