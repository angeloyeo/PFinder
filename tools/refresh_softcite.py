"""Verify the next batch of Softcite candidates against public source material."""

import csv
import hashlib
import io
import json
import os
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

from blacklight import legacy_monitor
from blacklight.collector import educational_countries, verify
from blacklight.discovery import canonical_doi, lookup_dois
from blacklight.filters import SEARCH_COUNTRIES
from blacklight.snapshot import ROOT, SnapshotStore, read, write

SOURCE = "Discovered via Softcite Extractions (CC BY 4.0); verified against public full text"


def refresh(directory=ROOT):
    directory = ROOT if directory is None else directory
    rows, state = read(directory, normalize=False)
    store = SnapshotStore(rows, state)
    candidates_file = directory / 'softcite-candidates.csv'
    raw = candidates_file.read_bytes()
    version = hashlib.sha256(raw).hexdigest()
    checkpoint = state.get('softcite', {})
    offset = checkpoint.get('next_offset', 0) if checkpoint.get('candidate_sha256') == version else 0
    candidates = list(csv.DictReader(io.StringIO(raw.decode('utf-8'))))
    limit = int(os.environ.get('SOFTCITE_VERIFY_LIMIT', '60'))
    if not 1 <= limit <= 150:
        raise ValueError('SOFTCITE_VERIFY_LIMIT must be between 1 and 150.')
    batch = []
    start = offset
    while offset < len(candidates) and len(batch) < limit:
        doi = canonical_doi(candidates[offset]['doi'])
        offset += 1
        if doi and doi not in store.rows:
            batch.append(doi)
    if offset == start:
        print('Softcite candidate list already processed.')
        return False

    countries = list(SEARCH_COUNTRIES)
    works, warnings = lookup_dois(batch, countries)
    if warnings:
        raise RuntimeError('Softcite OpenAlex lookup failed; checkpoint preserved.')
    today = datetime.now(timezone.utc)
    papers = [work for work in works.values()
              if work.get('type') in ('article', 'conference-paper')
              and '2021-01-01' <= (work.get('publication_date') or '') <= today.date().isoformat()
              and set(countries).intersection(educational_countries(work))
              and not work.get('is_retracted')]
    metadata, errors = legacy_monitor.epmc_lookup(papers)
    if errors:
        print('Softcite Europe PMC metadata was partially unavailable; trying publisher links.')

    def verify_candidate(paper):
        row = verify(paper, metadata.get(paper['doi'].split('doi.org/')[-1], {}))
        if row:
            row['source'] = SOURCE
        return row

    with ThreadPoolExecutor(max_workers=4) as pool:
        verified = [row for row in pool.map(verify_candidate, papers) if row]
    added = store.save_papers(verified, today)
    report = dict(candidate_sha256=version, next_offset=offset, candidates=len(candidates),
                  looked_up=len(batch), matched_scope=len(papers), new=added,
                  awaiting_review=checkpoint.get('awaiting_review', []) if checkpoint.get('candidate_sha256') == version else [])
    if batch:
        verified_dois = {row['doi'] for row in verified}
        report['awaiting_review'] = sorted(set(report['awaiting_review']) | (set(batch) - verified_dois))
    write(directory, store.load_papers(), dict(store.state, softcite=report))
    print(json.dumps({key: value if key != 'awaiting_review' else len(value) for key, value in report.items()}))
    return True
