"""Synchronize the validated collector snapshot with the D1 preview Worker."""

import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from blacklight.snapshot import read
from tools.export_d1_search import search_keys

ENDPOINT = "https://pfinder-d1-preview.angeloyeo.workers.dev/internal/sync"
BATCH_SIZE = 20


def request(token, method, payload=None):
    data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode()
    req = urllib.request.Request(ENDPOINT, data=data, method=method, headers={
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "User-Agent": "PFinder-GitHub-Actions/1.0",
    })
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=45) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code < 500 or attempt == 2:
                raise RuntimeError(f"D1 sync {method} failed with HTTP {error.code}.") from None
        except (urllib.error.URLError, TimeoutError):
            if attempt == 2:
                raise RuntimeError(f"D1 sync {method} could not reach the Worker.") from None
        time.sleep(2 ** attempt)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, stderr=subprocess.DEVNULL)


def previous_rows(revision):
    if not revision or not re.fullmatch(r"[a-f0-9]{40}", revision):
        return {}
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory)
        try:
            for name in ("papers.csv", "collection.json"):
                (path / name).write_bytes(git("show", f"{revision}:data/{name}"))
        except subprocess.CalledProcessError:
            return {}
        return {row["doi"].lower(): row for row in read(path)[0]}


def main():
    token = os.environ.get("D1_SYNC_TOKEN")
    if not token:
        raise SystemExit("D1_SYNC_TOKEN is missing.")
    revision = git("rev-parse", "HEAD").decode().strip()
    rows, _ = read(ROOT / "data")
    state = request(token, "GET")
    if state["revision"] == revision:
        print(f"D1 already synchronized to {revision}.")
        return
    previous = previous_rows(state["revision"])
    if previous.keys() - {row["doi"].lower() for row in rows}:
        raise SystemExit("The snapshot removed papers. An explicit deletion migration is required.")
    changed = [row for row in rows if previous.get(row["doi"].lower()) != row]
    if changed:
        request(token, "PATCH")
    for offset in range(0, len(changed), BATCH_SIZE):
        batch = []
        for row in changed[offset:offset + BATCH_SIZE]:
            search_text, title_key = search_keys(row)
            batch.append({"paper": row, "search_text": search_text, "title_key": title_key})
        result = request(token, "POST", batch)
        if result["processed"] != len(batch):
            raise RuntimeError("D1 sync returned an incomplete batch.")
    request(token, "PUT", {"revision": revision, "total": len(rows)})
    print(f"D1 synchronized to {revision}: {len(changed)} upserts, {len(rows)} papers.")


if __name__ == "__main__":
    main()
