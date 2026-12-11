"""Changing the alert limits from the dashboard (the LIMITS tab).

The limits live in config/thresholds.yaml. The alert engine reads them from one dictionary (`cfg`),
so changing that dictionary changes the alerts at once, and writing the same dictionary back to the file
makes the change last. Everything is checked BEFORE anything is changed, so a mistake in one box
never leaves the limits half-changed.
"""
import math
import os
from pathlib import Path

import yaml

# (warning key, critical key, "below" = alert when the value drops under the limit)
PAIRS = (
    ("warning_below", "critical_below", True),
    ("warning_above", "critical_above", False),
    ("warning_above_s", "critical_above_s", False),
)


def check_update(cfg: dict, body) -> tuple[dict, str | None]:
    """Returns (new values as {section: {key: number}}, error text or None). Does not change cfg."""
    if not isinstance(body, dict) or not body:
        return {}, "Nothing to save."
    new: dict[str, dict] = {}
    for section, values in body.items():
        if section not in cfg or not isinstance(cfg[section], dict):
            return {}, f"Unknown setting group: {section}"
        if not isinstance(values, dict):
            return {}, f"{section}: expected a list of numbers"
        for key, raw in values.items():
            if key not in cfg[section]:
                return {}, f"{section}: unknown setting {key}"
            if isinstance(raw, bool):
                return {}, f"{section} {key} must be a number"
            try:
                number = float(raw)
            except (TypeError, ValueError):
                return {}, f"{section} {key} must be a number"
            if not math.isfinite(number):
                return {}, f"{section} {key} must be a number"
            if isinstance(cfg[section][key], int) and number == int(number):
                number = int(number)           # satellites stay whole numbers
            new.setdefault(section, {})[key] = number

    for section, values in new.items():
        merged = {**cfg[section], **values}
        if merged.get("hysteresis", 0) < 0:
            return {}, f"{section}: hysteresis cannot be negative"
        for warn, crit, below in PAIRS:
            if warn in merged and crit in merged:
                if below and merged[crit] > merged[warn]:
                    return {}, f"{section}: critical must be at or below warning"
                if not below and merged[crit] < merged[warn]:
                    return {}, f"{section}: critical must be at or above warning"
        for key in ("warning_above_s", "critical_above_s"):
            if key in merged and merged[key] <= 0:
                return {}, f"{section}: time limits must be above 0"
    return new, None


def apply_update(cfg: dict, new: dict, path: Path) -> None:
    """Change cfg and save it. The file is written to a temporary name first, then swapped in."""
    for section, values in new.items():
        cfg[section].update(values)
    tmp = Path(str(path) + ".tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        yaml.safe_dump(cfg, fh, sort_keys=False)
    os.replace(tmp, path)
