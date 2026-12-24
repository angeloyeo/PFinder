"""Refresh OpenAlex topics and triage verified papers with no PFinder field."""
import argparse
import filecmp
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from blacklight.research_topics import mentions, rules_version
from blacklight.snapshot import read, write
from blacklight.taxonomy import normalize_fields
from blacklight.topic_triage import field_evidence


def summarize(work):
    words = {pos: word for word, positions in (work.get('abstract_inverted_index') or {}).items()
             for pos in positions}
    abstract = ' '.join(words.get(i, '|') for i in range(max(words, default=-1) + 1))
    topics = []
    for t in work.get('topics') or []:
        key = (t.get('id') or '').split('/')[-1]
        if not (key.startswith('T') and key[1:].isdigit() and t.get('display_name')):
            continue
        topics.append([key, t['display_name'],
                       *[(t.get(level) or {}).get('display_name', '') for level in ('domain', 'field', 'subfield')],
                       t.get('score')])
    primary = ((work.get('primary_topic') or {}).get('id') or '').split('/')[-1]
    return {'topics':topics, 'primary':primary, 'abstract':bool(words), 'matches':mentions(abstract),
            'id':work['id']}


def enrich(dois, records, cache_path, recheck=()):
    """Look up missing tags first, then recheck tags with no PFinder mapping."""
    missing = sorted(doi for doi in dois if not records.get(doi, {}).get('topics'))
    missing.extend(sorted(set(recheck) - set(missing)))
    refreshed = set()
    for start in range(0, len(missing), 75):
        part = missing[start:start + 75]
        params = {'filter':'doi:' + '|'.join(d.removeprefix('https://doi.org/') for d in part),
                  'select':'id,doi,topics,primary_topic,abstract_inverted_index', 'per_page':100}
        if os.environ.get('OPENALEX_API_KEY'):
            params['api_key'] = os.environ['OPENALEX_API_KEY']
        request = Request('https://api.openalex.org/works?' + urlencode(params), headers={'User-Agent':'PFinder topic refresh/1.0'})
        for attempt in range(3):
            try:
                with urlopen(request, timeout=30) as response:
                    works = json.load(response)['results']
                break
            except (OSError, ValueError, KeyError) as exc:
                code = getattr(exc, 'code', None)
                if code == 429:
                    print('OpenAlex rate limit reached. Building with saved coverage.', flush=True)
                    return refreshed
                if attempt == 2 or (code and code < 500):
                    print('Skipped batch', start, 'HTTP', code, flush=True)
                    works = []
                    break
                time.sleep(2 ** attempt)
        with cache_path.open('a', encoding='utf8') as f:
            for w in works:
                d = (w.get('doi') or '').lower()
                if d in part and isinstance(w.get('topics'), list):
                    entry = summarize(w)
                    if entry != records.get(d):
                        records[d] = entry
                        f.write(json.dumps([d, entry], ensure_ascii=False) + '\n')
                    refreshed.add(d)
        if start % 750 == 0 or start + len(part) == len(missing):
            print('Checked OpenAlex topics for', min(start + len(part), len(missing)), 'of', len(missing), 'requested DOIs.', flush=True)
        time.sleep(.15)
    return refreshed


def refresh(offline=False, *, directory=ROOT / 'data', cache_dir=ROOT / '.cache/research-topics'):
    rows, state = read(directory, normalize=False)
    dois = {row['doi'].lower() for row in rows}
    version = rules_version()
    cache = cache_dir / f'openalex-{version}.jsonl'
    cache.parent.mkdir(parents=True, exist_ok=True)
    records = dict(json.loads(line) for line in cache.read_text('utf8').splitlines()) if cache.exists() else {}
    target = directory / 'research-topic-annotations.jsonl'
    works, catalog = {}, {}
    term_rules_changed = False
    if target.exists():
        with target.open(encoding='utf8') as stream:
            header = json.loads(next(stream))
            catalog = header['catalog']
            works = {doi: work for doi, work in map(json.loads, stream) if doi in dois}
            term_rules_changed = header['rules'] != version
            if term_rules_changed:
                # The topic IDs and field provenance are independent of the tracked-term rules.
                for work in works.values():
                    work[2] = {}
    missing = {doi for doi in dois if doi not in works or not works[doi][0]}
    candidates = [r for r in rows if not normalize_fields(r)]
    candidate_text = {r['doi'].lower(): r['title'] + ' ' + r['quotes'] for r in candidates}
    refreshed = set()
    if not offline:
        recheck = {r['doi'].lower() for r in candidates} - missing
        recheck = {doi for doi in recheck if not field_evidence(works[doi][0], catalog, doi=doi, paper_text=candidate_text[doi])}
        refreshed = enrich(dois if term_rules_changed else missing, records, cache, recheck)
    refresh_from_cache = dois if term_rules_changed else missing
    for doi in sorted((refresh_from_cache | refreshed) & records.keys()):
        row = records[doi]
        topics = {}
        for key, name, domain, field, subfield, _ in row['topics']:
            catalog[key] = [name, domain, field, subfield]
            topics[key] = None
        works[doi] = [list(topics), row['abstract'], row['matches'], *works.get(doi, [])[3:]]

    assigned = unmapped = no_topics = 0
    for row in candidates:
        work = works.get(row['doi'].lower())
        if not work or not work[0]:
            no_topics += 1
            continue
        doi = row['doi'].lower()
        evidence = field_evidence(work[0], catalog, doi=doi, paper_text=candidate_text[doi])
        if not evidence:
            unmapped += 1
            continue
        row['fields'] = list(evidence)
        work[3:] = [evidence]
        assigned += 1

    compact = lambda value: json.dumps(value, ensure_ascii=False, separators=(',', ':'))
    used_topics = sorted({key for work in works.values() for key in work[0]})
    with tempfile.TemporaryDirectory(dir=directory) as staging:
        temporary = Path(staging) / target.name
        with temporary.open('w', encoding='utf8', newline='\n') as stream:
            stream.write(compact({'rules': version, 'catalog': {key: catalog[key] for key in used_topics}}) + '\n')
            for doi, work in sorted(works.items()):
                stream.write(compact([doi, work]) + '\n')
        annotations_changed = not target.exists() or not filecmp.cmp(temporary, target, shallow=False)
        if annotations_changed:
            temporary.replace(target)
    if assigned:
        write(directory, rows, state)
    print(f'OpenAlex field triage: {assigned} assigned; {unmapped} without a field mapping; '
          f'{no_topics} without OpenAlex topics. Archive: {len(dois)} papers.', flush=True)
    return bool(assigned or annotations_changed)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--offline', action='store_true', help='Reuse saved OpenAlex responses.')
    refresh(parser.parse_args().offline)
