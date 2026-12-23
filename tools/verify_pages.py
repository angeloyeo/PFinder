"""Verify public Pages serves the expected revision and paper snapshot."""
import json
import os
import subprocess
import time
import urllib.request
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
expected = json.loads((ROOT / 'data/collection.json').read_text(encoding='utf-8'))['dataset_sha256']
revision = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True, capture_output=True, check=True).stdout.strip()
pages_url = os.environ['PAGES_URL'].rstrip('/')
# Historical workflow runs can still supply the pre-rename Pages URL.
if pages_url == 'https://angeloyeo.github.io/MATLABPaperFinder':
    pages_url = 'https://angeloyeo.github.io/PFinder'
deadline = time.monotonic() + 300
while time.monotonic() < deadline:
    try:
        request = urllib.request.Request(pages_url + '/data/papers.json?revision=' + revision,
                                         headers={'Cache-Control': 'no-cache'})
        with urllib.request.urlopen(request, timeout=20) as response:
            published = json.load(response)['metadata']
        if published.get('dataset_sha256') == expected and published.get('source_revision') == revision:
            print('Pages verified: expected source revision and CSV SHA-256 are served.')
            break
    except (OSError, ValueError, KeyError):
        pass
    print('Waiting for Pages to serve the new revision...', flush=True)
    time.sleep(15)
else:
    raise SystemExit('Pages verification timed out. Inspect the Pages deployment and public URL.')
