"""Submit one registered historical batch after the previous publication is verified."""
import csv
import gzip
import json
import os
import re
import subprocess
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from blacklight.review_controls import control
from blacklight.backfill_retry import RETRY_INTERVAL, backfill_history, due_time

# The numbered prefix is immutable once submitted. Reorder the remaining suffix as needed.
PLAN = ('CN', 'US', 'IN', 'FR', 'CN', 'US', 'GB', 'IT', 'CN', 'US',
        'JP', 'AU', 'CN', 'US', 'KR', 'ES', 'DE', 'SG', 'TH', 'NZ')
DEADLINE = datetime(2027, 1, 3, 15, tzinfo=timezone.utc)
START = date(2021, 1, 1)
END = date(2026, 12, 31)
TITLE = re.compile(r'Backfill queue (\d+) ([A-Z]{2})')
ACTIVE = ('in_progress', 'queued', 'pending', 'waiting', 'requested', 'action_required')


def api(path):
    return json.loads(subprocess.check_output(
        ['gh', 'api', f'repos/{os.environ["GITHUB_REPOSITORY"]}/{path}'], text=True))


def canonical(value):
    return re.sub(r'^(?:https?://(?:dx\.)?doi\.org/|doi:\s*)', '', value.strip(), flags=re.I).lower()


def archive_dois(directory):
    state = json.loads((directory / 'collection.json').read_text(encoding='utf-8'))
    files = state.get('snapshot_files') or [
        'papers.csv' if (directory / 'papers.csv').exists() else 'papers.csv.gz']
    dois = set()
    for filename in files:
        path = directory / filename
        opener = gzip.open if path.suffix == '.gz' else open
        with opener(path, 'rt', newline='', encoding='utf-8-sig') as stream:
            dois.update(canonical(row['doi']) for row in csv.DictReader(stream) if row['doi'])
    return dois


def outstanding(directory, country, through, published, controls=None, *, history, now):
    first_month = START
    missing = searches = 0
    pending, due = set(), set()
    cutoff = now - RETRY_INTERVAL
    while first_month <= through:
        next_month = (first_month.replace(day=28) + timedelta(days=4)).replace(day=1)
        month_end = min(through, next_month - timedelta(days=1))
        path = directory / 'backfill' / country / f'{first_month:%Y-%m}.json'
        if not path.exists():
            missing += 1
        else:
            checkpoint = json.loads(path.read_text(encoding='utf-8'))
            missing += checkpoint['end'] < month_end.isoformat()
            searches += len(checkpoint['pending_searches']) + len(checkpoint['pending_pmc_pages'])
            for doi, tried in checkpoint['pending_verification'].items():
                suffix = canonical(doi)
                key = 'https://doi.org/' + suffix
                if suffix in published or control(controls, key):
                    continue
                pending.add(key)
                if due_time(key, tried, history, cutoff) is not None:
                    due.add(key)
        first_month = next_month
    return {'months': missing, 'searches': searches, 'dois': len(due), 'deferred': len(pending - due)}


def published_steps(run_id):
    jobs = api(f'actions/runs/{run_id}/jobs?per_page=100')['jobs']
    return {step['name']: step['conclusion'] for job in jobs if job['name'] == 'publish'
            for step in job['steps']}


def active_run():
    own_id = int(os.environ.get('GITHUB_RUN_ID', 0))
    for status in ACTIVE:
        runs = api(f'actions/runs?status={status}&per_page=100')['workflow_runs']
        for run in runs:
            if run['id'] != own_id and run['path'].split('@')[0] != '.github/workflows/backfill-queue.yml':
                return run
    return None


def summarize(message):
    print(message)
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as stream:
            print(message, file=stream)


def advance(now, directory=Path('data'), dry_run=False):
    if now >= DEADLINE - timedelta(hours=1):
        return summarize('Historical queue intake closed one hour before the deadline.')
    active = active_run()
    if active:
        return summarize(f'Waiting for active workflow {active["id"]}: {active["name"]}.')
    path = 'actions/workflows/backfill.yml/runs?branch=main&per_page=100'
    runs = api(path)['workflow_runs']
    page = runs
    submitted = set()
    page_number = 1
    while page:
        submitted.update(int(match[1]) for run in page if (match := TITLE.fullmatch(run['display_title'])))
        if len(page) < 100 or len(submitted) == len(PLAN):
            break
        page_number += 1
        page = api(f'{path}&page={page_number}')['workflow_runs']
    if all(position in submitted for position in range(1, len(PLAN) + 1)):
        return summarize(f'All {len(PLAN)} registered positions have been submitted.')
    if runs:
        prior = runs[0]
        steps = published_steps(prior['id'])
        if steps.get('Run python tools/verify_pages.py') != 'success':
            return summarize(f'Blocked: run {prior["id"]} has no successful public verification.')
        if (steps.get('Pause queue for OpenAlex rate limit') == 'success'
                and prior['updated_at'][:10] >= now.date().isoformat()):
            return summarize('OpenAlex HTTP 429: wait until the next UTC day.')
    through = min(END, now.date())
    published = archive_dois(directory)
    state = json.loads((directory / 'collection.json').read_bytes())
    controls = state.get('manual_review_controls')
    history = backfill_history(directory, state.get('verification_attempts', {}))
    for position, country in enumerate(PLAN, 1):
        if position in submitted:
            continue
        counts = outstanding(directory, country, through, published, controls, history=history, now=now)
        if not (counts['months'] or counts['searches'] or counts['dois']):
            summarize(f'Position {position}: {country} has no work due ({counts["deferred"]} deferred).')
            continue
        message = f'Position {position}/{len(PLAN)}: {country}, {json.dumps(counts)}.'
        if dry_run:
            return summarize(f'Dry run: {message}')
        active = active_run()
        if active:
            return summarize(f'Waiting for workflow {active["id"]}; dispatch skipped.')
        subprocess.run(['gh', 'workflow', 'run', 'backfill.yml', '--ref', 'main',
                        '-f', f'queue_item={position}', '-f', f'countries={country}',
                        '-f', f'start_date={START}', '-f', f'end_date={through}'], check=True)
        return summarize(f'Submitted {message}')
    return summarize('No registered batch has work due now.')


if __name__ == '__main__':
    advance(datetime.now(timezone.utc), dry_run=os.environ.get('DRY_RUN') == 'true')
