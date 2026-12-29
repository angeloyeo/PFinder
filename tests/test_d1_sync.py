import gzip
import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from blacklight.snapshot import encode
from tools import sync_d1


class SyncProjectionTests(unittest.TestCase):
    def test_storage_formats_and_historical_search_projection(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            root_patch = patch.object(sync_d1, "ROOT", root)
            root_patch.start()
            self.addCleanup(root_patch.stop)

            def git(*args):
                return subprocess.check_output(["git", *args], cwd=root, stderr=subprocess.DEVNULL)

            def commit():
                git("add", "-A")
                git("-c", "user.name=PFinder Test", "-c", "user.email=test@example.invalid",
                    "commit", "-qm", "snapshot")
                return git("rev-parse", "HEAD").decode().strip()

            git("init", "-q")
            (root / ".gitattributes").write_text("* -text\n")
            for name in ("blacklight/__init__.py", "blacklight/snapshot.py", "blacklight/taxonomy.py", "blacklight/review_controls.py",
                         "tools/export_d1.py", "tools/export_d1_search.py"):
                dest = root / name
                dest.parent.mkdir(exist_ok=True)
                dest.write_bytes((Path(__file__).resolve().parents[1] / name).read_bytes())

            data = root / "data"
            data.mkdir()
            (data / "reviewed-paper-fields.csv").write_text("doi,removed,added\n")
            a = {"doi": "https://doi.org/10.1000/a", "title": "First", "publication_date": "2026-01-01",
                 "quotes": "MATLAB was used."}
            b = {**a, "doi": "https://doi.org/10.1000/b", "title": "Second"}

            def manifest(content, files=None):
                state = {"dataset_sha256": hashlib.sha256(content).hexdigest()}
                if files:
                    state["snapshot_files"] = files
                (data / "collection.json").write_text(json.dumps(state))

            csv = encode([a, b])
            (data / "papers.csv").write_bytes(csv)
            manifest(csv)
            single = commit()

            (data / "papers.csv").unlink()
            (data / "papers.csv.gz").write_bytes(gzip.compress(csv))
            compressed = commit()
            self.assertEqual(sync_d1.plan(single, compressed)[1], [])

            (data / "papers.csv.gz").unlink()
            first, second = encode([a]), encode([b])
            (data / "papers.csv").write_bytes(first)
            (data / "papers-002.csv").write_bytes(second)
            manifest(first + second, ["papers.csv", "papers-002.csv"])
            split = commit()
            self.assertEqual(sync_d1.plan(compressed, split)[1], [])

            (data / "papers-002.csv").write_bytes(encode([{**b, "title": "Edited"}]))
            manifest(first + (data / "papers-002.csv").read_bytes(), ["papers.csv", "papers-002.csv"])
            edited = commit()
            self.assertEqual([item["paper"]["title"] for item in sync_d1.plan(split, edited)[1]], ["Edited"])

            export = root / "tools/export_d1_search.py"
            export.write_text(export.read_text().replace("return text, title_key", "return text + ' extra', title_key"))
            projected = commit()
            self.assertEqual(len(sync_d1.plan(edited, projected)[1]), 2)

    def test_new_main_does_not_replace_pending_target(self):
        base, pinned, latest = (char * 40 for char in "abc")
        digest = "0" * 64
        items = [{"paper": {"doi": f"https://doi.org/10.1000/{i}"}} for i in range(2)]
        calls = []

        def send(method, body=None):
            calls.append((method, body))
            return {
                "GET": {"protocol": 2, "day": "2026-12-28", "revision": None,
                        "pending": {"base": base, "target": pinned, "cursor": 1}},
                "PATCH": {"cursor": 1},
                "POST": {"cursor": 2},
                "PUT": {"revision": pinned},
            }[method]

        with patch.object(sync_d1, "plan", return_value=(2, items, digest)) as plan:
            sync_d1.synchronize(send, latest)
        plan.assert_called_once_with(base, pinned)
        self.assertEqual([method for method, _ in calls], ["GET", "PATCH", "POST", "PUT"])
        self.assertEqual(calls[2][1]["offset"], 1)
        self.assertEqual(calls[2][1]["items"], items[1:])
        self.assertEqual(calls[3][1]["target"], pinned)

    def test_only_explicit_manual_withdrawals_can_remove_a_paper(self):
        doi = "https://doi.org/10.1000/withdrawn"
        key = hashlib.sha256(doi.encode()).hexdigest()
        paper = {"paper": {"doi": doi}, "search_text": "", "title_key": ""}
        def project(revision):
            return [paper] if revision == "base" else []

        with patch.object(sync_d1, "projection", side_effect=project):
            for guard in ({}, {"owned": False, "state": "withheld"}, {"owned": True, "state": "published"},
                          {"owned": True, "state": "pending"}, {"owned": True, "state": "withheld"}):
                manifest = {"manual_review_controls": {key: guard}}
                with self.subTest(guard=guard), patch.object(sync_d1, "git", return_value=json.dumps(manifest)):
                    if guard.get("owned") and guard["state"] in ("pending", "withheld"):
                        total, changes, _ = sync_d1.plan("base", "target")
                        self.assertEqual((total, changes), (0, [{"withdraw_doi": doi}]))
                    else:
                        with self.assertRaisesRegex(RuntimeError, "without a manual withdrawal"):
                            sync_d1.plan("base", "target")
