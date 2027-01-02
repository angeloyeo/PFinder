"""Replenish the private review queue after confirmed papers are published."""
import csv
import heapq
import json
from collections import Counter, defaultdict, deque

from review.prepare import (
    EXCLUDED_DOIS, SEARCH_COUNTRIES, add_report, archive_dois, candidate, canonical_doi, control,
)


OUTSTANDING = """
SELECT r.doi FROM review_refill_requests r
WHERE NOT EXISTS (SELECT 1 FROM review_candidates c WHERE c.replaces_doi=r.doi)
ORDER BY r.published_at, r.doi
"""
INSERT = """
INSERT INTO review_candidates
    (doi,country,title,year,priority,affiliations_json,links_json,sentences_json,hints_json,
     hold_reason,paper_json,checkpoint,replaces_doi)
SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?
ON CONFLICT DO NOTHING
RETURNING doi
"""


def ranked_groups(directory, excluded, limit):
    state = json.loads((directory / 'collection.json').read_text(encoding='utf-8'))
    controls = state.get('manual_review_controls')
    work = state.get('pending_verification') or {}
    excluded = excluded | EXCLUDED_DOIS | {'https://doi.org/' + doi for doi in archive_dois(directory)}
    holds = {}
    for path in sorted((directory / 'backfill').glob('*/????-??.json')):
        country = path.parent.name
        if country not in SEARCH_COUNTRIES:
            continue
        scope = json.loads(path.read_text(encoding='utf-8'))
        history = scope.get('awaiting_history') or {}
        for raw, pending in scope.get('pending_verification', {}).items():
            doi = canonical_doi(raw)
            if not doi or doi in excluded or control(controls, doi):
                continue
            record = history.get(raw) or {}
            reason = record.get('last_reason')
            stamp = record.get('last_recorded_at', '')
            if not reason:
                continue
            if doi not in holds or stamp > holds[doi][0]:
                holds[doi] = stamp, country, path.name, record, pending

    softcite = {}
    if (directory / 'softcite-candidates.csv').is_file():
        with (directory / 'softcite-candidates.csv').open(encoding='utf-8-sig', newline='') as stream:
            for row in csv.DictReader(stream):
                doi = canonical_doi(row['doi'])
                if doi in holds:
                    softcite[doi] = row

    heaps = defaultdict(list)
    sizes = Counter()
    for doi, (stamp, country, checkpoint, record, pending) in holds.items():
        reason = record['last_reason']
        if reason.startswith('metadata_'):
            continue
        reports = {}
        if isinstance(pending, dict):
            add_report(reports, doi, pending)
        report = reports.get(doi, {})
        if report.get('status') in ('confirmed', 'no_product_in_pmc_body'):
            continue
        report.update(awaiting_at=stamp, awaiting_reason=reason,
                      awaiting_count=sum((record.get('reason_counts') or {}).values()))
        metadata = work.get(doi)
        row = candidate(doi, country, f'{country}/{checkpoint}', metadata if isinstance(metadata, dict) else {},
                        report, softcite.get(doi, {}), None, False)
        sizes[reason] += 1
        entry = (row['priority'], stamp, doi, row)
        heap = heaps[reason]
        if len(heap) < limit:
            heapq.heappush(heap, entry)
        elif entry > heap[0]:
            heapq.heapreplace(heap, entry)
    return {reason: deque(entry[-1] for entry in sorted(heap, reverse=True))
            for reason, heap in heaps.items()}, sizes


def refill(query, directory):
    outstanding = query(OUTSTANDING)
    if not outstanding:
        return 0
    existing = {row['doi'] for row in query('SELECT doi FROM review_candidates')}
    groups, sizes = ranked_groups(directory, existing, len(outstanding) + 1)
    selected = Counter()
    filled = 0
    for request in outstanding:
        while groups:
            # Preserve the backfill mix among candidates with similarly useful material.
            reason = max(groups, key=lambda key: (groups[key][0]['priority'] // 100,
                                                  sizes[key] / (selected[key] + 1), key))
            row = groups[reason].popleft()
            if not groups[reason]:
                del groups[reason]
            params = tuple(row[key] for key in ('doi', 'country', 'title', 'year', 'priority'))
            params += tuple(json.dumps(row[key], ensure_ascii=False)
                            for key in ('affiliations', 'links', 'sentences', 'hints'))
            params += (row['hold_reason'], json.dumps(row['paper']) if row['paper'] else None,
                       row['checkpoint'], request['doi'])
            if query(INSERT, params):
                selected[reason] += 1
                filled += 1
                break
            if query('SELECT doi FROM review_candidates WHERE replaces_doi=?', (request['doi'],)):
                break
    print(f'Staff Review candidates replenished: {filled}.')
    return filled
