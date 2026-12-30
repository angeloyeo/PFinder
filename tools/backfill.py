"""Collect historical periods independently, then merge validated snapshots."""
import calendar
import hashlib
import json
import os
import re
import sys
import time
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from blacklight.collector import collect, DEFAULT_COUNTRIES
from blacklight.backfill_retry import RETRY_INTERVAL, backfill_history, due_time, merge_attempts
from blacklight.store import utcnow
from blacklight.filters import SEARCH_COUNTRIES
from blacklight.snapshot import SnapshotStore, read, write
from blacklight.institutions import combine_countries
from blacklight.review_controls import control


def periods(end=None, start=None):
    end = end or date.fromisoformat(os.environ.get('BACKFILL_END') or datetime.now(timezone.utc).date().isoformat())
    start = start or date.fromisoformat(os.environ.get('BACKFILL_START') or '2021-04-01')
    if start > end or start.day != 1 or start.month not in (1, 4, 7, 10):
        raise ValueError('Backfill start must be a quarter boundary on or before the end date.')
    output = []
    while start <= end:
        next_start = date(start.year + (start.month == 10), (start.month + 2) % 12 + 1, 1)
        output.append({'label': start.strftime('%Y-%m'), 'start': start.isoformat(),
                       'end': min(end, next_start - timedelta(days=1)).isoformat()})
        start = next_start
    return output


def output(key, value):
    if os.environ.get('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as stream:
            stream.write(f'{key}={value}\n')


def month_state(start, end, country, previous=None):
    """Initialize new work, retaining unfinished DOIs when the current month grows."""
    if previous and (previous['start'], previous['country']) != (start, country):
        raise ValueError('Backfill checkpoint does not match its country and month.')
    if previous and previous['end'] == end:
        return previous
    if previous and previous['end'] > end:
        raise ValueError('Refusing to shorten a saved backfill month.')
    return dict(start=start, end=end, country=country,
                pending_searches=[[start, end, country, term, 1] for term in ('MATLAB', 'Simulink')],
                pending_pmc_pages=[None], pending_verification=(previous or {}).get('pending_verification', {}),
                awaiting_history=(previous or {}).get('awaiting_history', {}),
                negative_dois=(previous or {}).get('negative_dois', {}), updated_at='')


def remaining(scope, controls=None, published=()):
    return dict(search_pages=len(scope['pending_searches']) + len(scope['pending_pmc_pages']),
                pending_dois=sum(doi not in published and not control(controls, doi) for doi in scope['pending_verification']))


def file_digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None


def collect_period(directory, *, source=None):
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    source = Path(source or ROOT / 'data')
    rows, state = read(source, normalize=False)
    store = SnapshotStore(rows, state)
    start, end = (date.fromisoformat(os.environ[key]) for key in
                  ('COLLECT_PUBLICATION_START', 'COLLECT_PUBLICATION_END'))
    countries = sorted({code.strip().upper() for code in os.environ.get('COLLECT_COUNTRIES', DEFAULT_COUNTRIES).split(',')})
    if not countries or not set(countries) <= SEARCH_COUNTRIES.keys():
        raise ValueError('Historical collection requires supported country codes.')
    if start.day != 1 or start > end:
        raise ValueError('Historical collection must start on the first day of a month.')
    scopes, baselines = {}, {}
    low = start
    while low <= end:
        high = min(end, low.replace(day=calendar.monthrange(low.year, low.month)[1]))
        for country in countries:
            key = f'{country}/{low:%Y-%m}.json'
            path = source / 'backfill' / key
            previous = json.loads(path.read_text(encoding='utf-8')) if path.exists() else None
            scopes[key] = month_state(low.isoformat(), high.isoformat(), country, previous)
            baselines[key] = file_digest(path)
        low = high + timedelta(days=1)
    controls = state.get('manual_review_controls', {})
    history = backfill_history(source, state.get('verification_attempts', {}))
    def has_due_work(scope, cutoff):
        if scope['pending_searches'] or scope['pending_pmc_pages']:
            return True
        return any(doi not in store.rows and not control(controls, doi)
                   and due_time(doi, tried, history, cutoff) is not None
                   for doi, tried in scope['pending_verification'].items())

    work = sorted(scopes, key=lambda key: (scopes[key]['updated_at'], key))
    budget = int(os.environ.get('COLLECT_VERIFY_LIMIT', '300'))
    if not 1 <= budget <= 1000:
        raise ValueError('Verification budget must be between 1 and 1000.')
    deadline = time.monotonic() + 40 * 60
    captured = dict(new=0, verified=0, searches=0, warnings=[], countries=countries, openalex_rate_limited=False)
    captured['pending_reasons'] = Counter()
    known = set(store.rows)
    original_attempts = dict(state.get('verification_attempts', {}))
    error, checkpoints = '', {}
    def save_pass():
        # The uploaded delta and its checkpoints are merged in the same Git commit.
        # A job interrupted during a later month still has a usable earlier pass.
        attempts = {doi: when for doi, when in store.state.get('verification_attempts', {}).items()
                    if when != original_attempts.get(doi)}
        write(directory, [store.rows[doi] for doi in store.rows.keys() - known],
              dict(verification_attempts=attempts, university_countries=store.state.get('university_countries', {})))
        outstanding = {key: remaining(scope, controls, store.rows) for key, scope in scopes.items()}
        status = 'complete'
        if any(any(counts.values()) for counts in outstanding.values()):
            cutoff = utcnow() - RETRY_INTERVAL
            status = 'partial' if any(has_due_work(scope, cutoff) for scope in scopes.values()) else 'deferred'
        report = dict(label=os.environ['BACKFILL_LABEL'], start=start.isoformat(), end=end.isoformat(),
                      status='failed' if error else status, error=error, remaining=outstanding,
                      checkpoints=checkpoints, collection=captured)
        temporary = directory / 'run-report.tmp'
        temporary.write_text(json.dumps(report), encoding='utf-8')
        temporary.replace(directory / 'run-report.json')
        return report

    report = save_pass()
    try:
        for key in work:
            if budget <= 0 or time.monotonic() >= deadline:
                break
            scope = scopes[key]
            now = utcnow()
            if not has_due_work(scope, now - RETRY_INTERVAL):
                continue
            result = collect(store, now=now, countries_override=[scope['country']], period=scope,
                             period_limit=budget, retry_history=history)
            captured['pending_reasons'].update(result['pending_reasons'])
            for metric in ('new', 'verified', 'searches'):
                captured[metric] += result[metric]
            notes = result['errors'] + result['warnings']
            captured['warnings'].extend(notes)
            if result['verification_failures'] and not result['new']:
                error = f"Full-text verification failed for {result['verification_failures']} candidates."
            captured['openalex_rate_limited'] |= result['openalex_rate_limited'] or any(
                '429' in note and 'OpenAlex' in note for note in notes)
            budget -= result['scheduled']
            path = directory / 'backfill' / key
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(scope, sort_keys=True, indent=2) + '\n', encoding='utf-8', newline='\n')
            checkpoints[key] = baselines[key]
            report = save_pass()
            if result['openalex_rate_limited']:
                break
    except Exception as exception:
        error = str(exception)
        report = save_pass()
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as summary:
            summary.write('\nCountry / month | Pending searches | Pending DOIs\n--- | ---: | ---:\n')
            for key, counts in report['remaining'].items():
                summary.write(f"{key[:-5]} | {counts['search_pages']} | {counts['pending_dois']}\n")
            if captured['pending_reasons']:
                summary.write('\nUnresolved assignments in this job | Count\n--- | ---:\n')
                for reason, count in captured['pending_reasons'].most_common():
                    summary.write(f"{reason.replace('_', ' ')} | {count}\n")
    print(json.dumps({'period': report['label'], 'status': report['status'], 'error': error, 'new': captured['new']}), flush=True)
    return report['status'] in ('complete', 'deferred')


def merge(directory, destination=None, expected=None):
    destination = Path(destination or ROOT / 'data')
    rows, state = read(destination, normalize=False)
    store = SnapshotStore(rows, state)
    now = datetime.now(timezone.utc)
    reports, checkpoint_updates = [], {}
    attempts = dict(state.get('verification_attempts', {}))
    for report_path in sorted(Path(directory).glob('*/run-report.json')):
        report = json.loads(report_path.read_text(encoding='utf-8'))
        incoming, incoming_state = read(report_path.parent, normalize=False)
        for key, baseline in report.get('checkpoints', {}).items():
            path = Path(key)
            if len(path.parts) != 2 or path.parts[0] not in SEARCH_COUNTRIES or not re.fullmatch(r'\d{4}-\d{2}\.json', path.name):
                raise ValueError('Invalid backfill checkpoint path.')
            target = destination / 'backfill' / path
            saved = report_path.parent / 'backfill' / path
            payload = saved.read_bytes()
            controls = state.get('manual_review_controls')
            if controls:
                scope = json.loads(payload)
                prior = json.loads(target.read_bytes()).get('pending_verification', {}) if target.exists() else {}
                # An old artifact cannot retire a held DOI or requeue a final decision.
                pending = scope['pending_verification']
                scope['pending_verification'] = {doi: tried for doi, tried in pending.items() if not control(controls, doi)}
                scope['pending_verification'].update({doi: tried for doi, tried in (pending | prior).items()
                        if (control(controls, doi) or {}).get('state') == 'pending'})
                if 'awaiting_history' in scope:
                    scope['awaiting_history'] = {doi: record for doi, record in scope['awaiting_history'].items()
                                                 if doi in scope['pending_verification']}
                payload = (json.dumps(scope, sort_keys=True, indent=2) + '\n').encode('utf-8')
            if file_digest(target) not in (baseline, hashlib.sha256(payload).hexdigest()):
                raise RuntimeError('Backfill month changed concurrently: ' + key)
            checkpoint_updates[target] = payload
        store.save_papers([row for row in incoming if row['doi'].lower() not in store.rows], now)
        merge_attempts(attempts, incoming_state.get('verification_attempts', {}))
        store.state['university_countries'] = combine_countries(
            store.state.get('university_countries', {}), incoming_state.get('university_countries', {}))
        reports.append(report)
    if not reports:
        raise RuntimeError('No validated backfill snapshots were downloaded.')
    expected = expected or periods()
    finished = {report['label'] for report in reports if report['status'] in ('complete', 'deferred')}
    missing = [period['label'] for period in expected if period['label'] not in finished]
    summaries = [{key: report[key] for key in ['label', 'start', 'end', 'status']} |
                 {'new': report['collection'].get('new', 0),
                  'verified': report['collection'].get('verified', 0),
                  'warnings': len(report['collection'].get('warnings', [])),
                  'remaining': report.get('remaining', {})} for report in reports]
    added = len(store.rows) - len(rows)
    report = dict(completed_at=now.isoformat(), publication_start='2021-01-01',
                  publication_end=now.date().isoformat(), new=added, errors=[],
                  warnings=['Backfill needs retry: ' + label for label in missing],
                  coverage_complete=False, backfill_batches=summaries,
                  searches=sum(item['collection'].get('searches', 0) for item in reports),
                  verified=sum(item['collection'].get('verified', 0) for item in reports),
                  countries=sorted({country for item in reports for country in item['collection'].get('countries', [])}))
    if all('pending_reasons' in item['collection'] for item in reports):
        reasons = Counter()
        for item in reports:
            reasons.update(item['collection']['pending_reasons'])
        report['pending_reasons'] = dict(reasons)
    store.state.update(collection=report, verification_attempts=attempts,
                       backfill_publication_start='2021-01-01', backfill_cursor=0)
    write(destination, store.load_papers(), store.state)
    for path, payload in checkpoint_updates.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)
    print(json.dumps({'added': added, 'papers': len(store.rows), 'batches': len(reports), 'needs_retry': missing}))
    output('incomplete', str(bool(missing)).lower())
    output('rate_limited', str(any(item['collection'].get('openalex_rate_limited', False)
                                   for item in reports)).lower())
    return report


if __name__ == '__main__':
    command = sys.argv[1]
    if command == 'plan':
        matrix = json.dumps({'include': periods()})
        print(matrix)
        output('matrix', matrix)
        output('end', periods()[-1]['end'])
    elif command == 'collect':
        if not collect_period(sys.argv[2]):
            raise SystemExit(1)
    elif command == 'merge':
        merge(sys.argv[2])
        from tools.refresh_openalex_topics import refresh as refresh_topics
        refresh_topics()
        from tools.refresh_github import git
        if git('ls-remote', 'origin', 'refs/heads/main').split()[0] != git('rev-parse', 'HEAD'):
            raise RuntimeError('main changed; merged data was not pushed.')
        git('config', 'user.name', 'github-actions[bot]')
        git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com')
        git('add', '--', ':(glob)data/papers*.csv*', 'data/collection.json', 'data/research-topic-annotations.jsonl', 'data/backfill')
        git('commit', '-m', 'Merge historical paper collection [skip ci]')
        git('push', 'origin', 'HEAD:main')
