"""Collect historical periods independently, then merge validated snapshots."""
import json
import os
import shutil
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from blacklight.collector import collect
from blacklight.refresh_csv import refresh
from blacklight.snapshot import SnapshotStore, read, write
from blacklight.institutions import combine_countries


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


def collect_period(directory):
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    for name in ['papers.csv', 'collection.json']:
        shutil.copy2(ROOT / 'data' / name, directory / name)
    captured = {}
    def collector(store):
        captured.update(collect(store))
        return captured
    status, error = 'complete', ''
    try:
        refresh(directory, collector)
        if captured.get('openalex_search_failures') or not set(map(tuple, captured['searched_windows'])).issubset(
                map(tuple, captured['successful_windows'])):
            status = 'partial'
    except Exception as exception:
        status, error = 'failed', str(exception)
    report = dict(label=os.environ['BACKFILL_LABEL'], start=os.environ['COLLECT_PUBLICATION_START'],
                  end=os.environ['COLLECT_PUBLICATION_END'], status=status, error=error,
                  collection=captured)
    (directory / 'run-report.json').write_text(json.dumps(report), encoding='utf-8')
    print(json.dumps({'period': report['label'], 'status': status, 'new': captured.get('new', 0)}), flush=True)
    return status == 'complete'


def merge(directory, destination=None, expected=None):
    destination = Path(destination or ROOT / 'data')
    rows, state = read(destination)
    store = SnapshotStore(rows, state)
    known = set(store.rows)
    now = datetime.now(timezone.utc)
    reports = []
    attempts = dict(state.get('verification_attempts', {}))
    for report_path in sorted(Path(directory).glob('*/run-report.json')):
        report = json.loads(report_path.read_text(encoding='utf-8'))
        incoming, incoming_state = read(report_path.parent)
        store.save_papers([row for row in incoming if row['doi'].lower() not in known], now)
        attempts.update(incoming_state.get('verification_attempts', {}))
        store.state['university_countries'] = combine_countries(
            store.state.get('university_countries', {}), incoming_state.get('university_countries', {}))
        reports.append(report)
    if not reports:
        raise RuntimeError('No validated backfill snapshots were downloaded.')
    expected = expected or periods()
    completed = {report['label'] for report in reports if report['status'] == 'complete'}
    missing = [period['label'] for period in expected if period['label'] not in completed]
    summaries = [{key: report[key] for key in ['label', 'start', 'end', 'status']} |
                 {'new': report['collection'].get('new', 0),
                  'verified': report['collection'].get('verified', 0),
                  'warnings': len(report['collection'].get('warnings', []))} for report in reports]
    added = len(store.rows) - len(rows)
    report = dict(completed_at=now.isoformat(), publication_start='2021-01-01',
                  publication_end=now.date().isoformat(), new=added, errors=[],
                  warnings=['Backfill needs retry: ' + label for label in missing],
                  coverage_complete=False, backfill_batches=summaries,
                  searches=sum(item['collection'].get('searches', 0) for item in reports),
                  verified=sum(item['collection'].get('verified', 0) for item in reports),
                  countries=sorted({country for item in reports for country in item['collection'].get('countries', [])}))
    store.state.update(collection=report, verification_attempts=attempts,
                       backfill_publication_start='2021-01-01', backfill_cursor=0)
    write(destination, store.load_papers(), store.state)
    print(json.dumps({'added': added, 'papers': len(store.rows), 'batches': len(reports), 'needs_retry': missing}))
    output('incomplete', str(bool(missing)).lower())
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
        git('add', '--', 'data/papers.csv', 'data/collection.json', 'data/research-topic-annotations.jsonl')
        git('commit', '-m', 'Merge historical paper collection [skip ci]')
        git('push', 'origin', 'HEAD:main')
