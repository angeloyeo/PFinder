"""Identify the Git snapshot used by the D1 search API."""

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SEARCH_INPUTS = (
    "data/papers.csv",
    "data/papers.csv.gz",
    "blacklight/snapshot.py",
    "blacklight/taxonomy.py",
    "data/reviewed-paper-fields.csv",
    "tools/export_d1_search.py",
)


def search_revision():
    revision = subprocess.check_output(
        ["git", "log", "-1", "--format=%H", "--", *SEARCH_INPUTS],
        cwd=ROOT, text=True,
    ).strip()
    if not revision:
        raise RuntimeError("Could not determine the D1 search snapshot revision.")
    return revision
