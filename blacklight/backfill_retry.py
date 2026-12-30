"""Shared retry timing for historical collection and queue dispatch."""
import json
from datetime import datetime, timedelta, timezone

RETRY_INTERVAL = timedelta(hours=24)


def _as_utc(value):
    parsed = datetime.fromisoformat(value)
    return parsed.astimezone(timezone.utc) if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def merge_attempts(target, incoming):
    """Keep the latest timestamp for each DOI, including records unique to either source."""
    for doi, when in incoming.items():
        if not when:
            continue
        doi = doi.lower()
        previous = target.get(doi)
        if not previous or _as_utc(when) > _as_utc(previous):
            target[doi] = when


def backfill_history(directory, verified):
    # A metadata lookup can consume a slot without reaching full-text verification.
    # Such assignments are recorded only in the country/month checkpoints.
    history = dict(verified)
    for path in (directory / 'backfill').glob('*/*.json'):
        merge_attempts(history, json.loads(path.read_bytes())['pending_verification'])
    return history


def due_time(doi, local_time, history, cutoff):
    """Return the last assignment for sorting, or None while the DOI is cooling down."""
    times = [_as_utc(t) for t in (local_time, history.get(doi.lower())) if t]
    if not times:
        return ''
    latest = max(times)
    return latest.isoformat() if latest <= cutoff else None
