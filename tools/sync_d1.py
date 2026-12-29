"""Synchronize the validated collector snapshot with the D1 preview Worker."""

import argparse
import hashlib
import http.client
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from blacklight.review_controls import review_key
from tools.d1_revision import SEARCH_INPUTS, search_revision

ENDPOINT = "https://pfinder-d1-preview.angeloyeo.workers.dev/internal/sync"
BATCH_SIZE = 20
PROJECT = """
import json
from pathlib import Path
from blacklight.snapshot import read
from tools.export_d1_search import search_keys

for paper in read(Path("data"))[0]:
    text, title = search_keys(paper)
    print(json.dumps({"paper": paper, "search_text": text, "title_key": title},
                     ensure_ascii=True))
"""


def request(token, method, payload=None):
    req = urllib.request.Request(
        ENDPOINT, method=method,
        data=None if payload is None else json.dumps(payload).encode(),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "User-Agent": "PFinder-D1-Sync/2",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=45) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"D1 sync {method} failed with HTTP {error.code}.") from None
    except (OSError, http.client.HTTPException, ValueError):
        raise RuntimeError(f"D1 sync {method} did not return a valid response.") from None


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, stderr=subprocess.DEVNULL)


def projection(revision):
    if not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError("Invalid snapshot revision.")
    # Run the loader and search projection from the same trusted Git revision as
    # the data. Loading both snapshots with today's code hides projection changes.
    paths = [*SEARCH_INPUTS, "blacklight/__init__.py", "tools/export_d1.py"]
    files = git("ls-tree", "-r", "--name-only", revision, "data").decode().splitlines()
    paths = [path for path in paths if not path.startswith(":")]
    paths.extend(path for path in files if re.fullmatch(r"data/papers(?:-[0-9]+)?\.csv(?:\.gz)?", path))
    available = set(git("ls-tree", "-r", "--name-only", revision, "--", *paths).decode().splitlines())
    with tempfile.TemporaryDirectory() as directory:
        for name in sorted(available):
            destination = Path(directory, name)
            destination.parent.mkdir(parents=True, exist_ok=True)
            with destination.open("wb") as output:
                subprocess.run(["git", "show", f"{revision}:{name}"], cwd=ROOT,
                               stdout=output, stderr=subprocess.DEVNULL, check=True)
        with tempfile.TemporaryFile() as output:
            subprocess.run([sys.executable, "-c", PROJECT], cwd=directory, stdout=output,
                           stderr=subprocess.DEVNULL, check=True)
            output.seek(0)
            for line in output:
                yield json.loads(line)


def fingerprint(item):
    # D1 preserves the stored discovery date on updates.
    paper = {key: value for key, value in item["paper"].items() if key != "discovered_at"}
    return hashlib.sha256(json.dumps(
        [paper, item["search_text"], item["title_key"]], sort_keys=True,
        separators=(",", ":"), ensure_ascii=True,
    ).encode()).digest()


def plan(base, target):
    previous = {item["paper"]["doi"].lower(): fingerprint(item)
                for item in projection(base)} if base else {}
    changed = []
    total = 0
    for item in projection(target):
        doi = item["paper"]["doi"].lower()
        total += 1
        if previous.pop(doi, None) != fingerprint(item):
            changed.append(item)
    if previous:
        controls = json.loads(git("show", f"{target}:data/collection.json")).get("manual_review_controls", {})
        for doi in previous:
            guard = controls.get(review_key(doi), {})
            if guard.get("owned") is not True or guard.get("state") not in ("withheld", "pending"):
                raise RuntimeError("The target removed papers without a manual withdrawal. An explicit deletion migration is required.")
            changed.append({"withdraw_doi": doi})
    changed.sort(key=lambda item: item.get("withdraw_doi") or item["paper"]["doi"].lower())
    digest = hashlib.sha256()
    for item in changed:
        digest.update(json.dumps(item, sort_keys=True, separators=(",", ":")).encode())
        digest.update(b"\n")
    return total, changed, digest.hexdigest()


def synchronize(send, latest):
    state = send("GET")
    if state.get("stop") == "cloudflare_daily_quota":
        print("D1 stop=cloudflare_daily_quota")
        return
    if state.get("protocol") != 2:
        raise RuntimeError("D1 sync protocol 2 is required.")
    pending = state.get("pending")
    base = pending["base"] if pending else state["revision"]
    target = pending["target"] if pending else latest
    if base == target and not pending:
        print(f"D1 base={base} target={target} changed=0 processed=0 remaining=0 "
              f"rows_read={state.get('rows_read', 0)} rows_written=0 stop=current")
        return
    total, changed, digest = plan(base, target)
    job = {"base": base, "target": target, "total": total, "count": len(changed), "digest": digest}
    withdrawals = sum("withdraw_doi" in item for item in changed)
    if withdrawals:
        if not state.get("review_withdrawals"):
            raise RuntimeError("Deploy the D1 sync Worker with manual withdrawal support before resuming.")
        job["withdrawals"] = withdrawals
    print(f"D1 base={base or 'empty'} target={target} snapshot={total} changed={len(changed)}")
    reads = state.get("rows_read", 0)
    writes = state.get("rows_written", 0)
    offset = pending.get("cursor", 0) if pending else 0
    day = state["day"]

    def log(reason):
        print(f"D1 rows_read={reads} rows_written={writes} processed={offset} "
              f"remaining={len(changed) - offset} stop={reason}")

    def submit(method, payload):
        nonlocal reads, writes
        result = send(method, {**payload, "day": day})
        reads += result.get("rows_read", 0)
        writes += result.get("rows_written", 0)
        if result.get("stop"):
            log(result["stop"])
            return None
        return result

    try:
        result = submit("PATCH", job)
        if result is None:
            return
        offset = result["cursor"]
        while offset < len(changed):
            result = submit("POST", {"target": target, "digest": digest, "offset": offset,
                                     "items": changed[offset:offset + BATCH_SIZE]})
            if result is None:
                return
            cursor = result["cursor"]
            if not offset < cursor <= len(changed):
                raise RuntimeError("D1 sync returned an invalid cursor.")
            offset = cursor
            if offset % (20 * BATCH_SIZE) == 0:
                log("in_progress")
        if submit("PUT", {"target": target, "digest": digest}) is not None:
            log("complete")
    except (RuntimeError, KeyError, ValueError):
        log("error")
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", nargs=2, metavar=("BASE", "TARGET"))
    args = parser.parse_args()
    try:
        if args.dry_run:
            base, target = (git("rev-parse", "--verify", rev + "^{commit}").decode().strip()
                            for rev in args.dry_run)
            total, changed, _ = plan(base, target)
            print(f"D1 dry run base={base} target={target} snapshot={total} changed={len(changed)}")
            return
        token = os.environ.get("D1_SYNC_TOKEN")
        if not token:
            raise RuntimeError("D1_SYNC_TOKEN is missing.")
        synchronize(lambda method, body=None: request(token, method, body), search_revision())
    except subprocess.CalledProcessError:
        raise SystemExit("D1 snapshot or historical projection is unavailable.") from None
    except RuntimeError as error:
        raise SystemExit(str(error)) from None


if __name__ == "__main__":
    main()
