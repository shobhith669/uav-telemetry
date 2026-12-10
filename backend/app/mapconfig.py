"""Where the dashboard gets its Google Maps key.

The key is a secret that belongs to YOU, so it is never written in the code (this repository is public).
It is looked for in two places, in this order:
  1. the environment variable GOOGLE_MAPS_API_KEY
  2. the file config/google_maps_key.txt (one line: the key). That file is listed in .gitignore, so git never uploads it.
If neither exists the dashboard simply shows no GOOGLE option and keeps using the grid.
"""
import os
from pathlib import Path

KEY_FILE = Path(__file__).resolve().parents[2] / "config" / "google_maps_key.txt"
ENV_NAME = "GOOGLE_MAPS_API_KEY"


def clean(text):
    """Strip spaces, quotes and a stray 'key=' that people paste along with the key. Empty becomes None."""
    if text is None:
        return None
    text = text.strip().strip("\"'").strip()
    if text.lower().startswith("key="):
        text = text[4:].strip()
    # a real key is one word of letters, digits, '-' and '_'; anything else is a paste mistake
    if not text or not all(c.isalnum() or c in "-_" for c in text):
        return None
    return text


def load_google_key(path=KEY_FILE, env=None):
    """Return the key as a string, or None if there is no usable key."""
    env = os.environ if env is None else env
    key = clean(env.get(ENV_NAME))
    if key:
        return key
    try:
        lines = Path(path).read_text(encoding="utf-8-sig").splitlines()
    except OSError:
        return None
    for line in lines:                      # first non-empty line that is not a comment
        line = line.strip()
        if line and not line.startswith("#"):
            return clean(line)
    return None
