"""Apply explicitly queued reviews through the validated PFinder snapshot."""
import argparse
import calendar
import json
import os
import re
import sqlite3
import sys
from contextlib import closing
from datetime import date, datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from blacklight.collector import educational_countries, eligible_document, verified_row
from blacklight.discovery import canonical_doi, lookup_dois
from blacklight.filters import SEARCH_COUNTRIES
from blacklight.institutions import combine_countries, university_countries
from blacklight.review_controls import review_key
from blacklight.snapshot import EXCLUDED_DOIS, SnapshotStore, read, write
from tools.refresh_github import git

QUEUED = """
    SELECT a.doi, a.revision, d.verdict, d.products_json, d.quote, d.source_url, d.title, d.authors, d.matlab_releases,
           (SELECT group_concat(m.country) FROM review_candidate_countries m WHERE m.doi=c.doi) AS countries,
           c.paper_json, c.checkpoint
      FROM review_applications a
      JOIN review_candidates c ON c.doi=a.doi AND c.revision=a.revision
      JOIN review_decisions d ON d.doi=a.doi AND d.revision=a.revision
     WHERE a.state='queued'
     ORDER BY a.requested_at, a.doi
"""
ACK = """UPDATE review_applications SET state=?, applied_at=?, error=?
           WHERE doi=? AND revision=? AND state='queued'"""
ERRORS = json.loads((ROOT / 'review/application-errors.json').read_text(encoding='utf-8'))


class Ineligible(ValueError):
    """A reviewer can see the reason and correct or retry the decision."""

    def __init__(self, reason):
        super().__init__(ERRORS[reason]['message'])


def cloud_query(sql, params=()):
    account = os.environ['CLOUDFLARE_ACCOUNT_ID']
    database = os.environ['PFINDER_REVIEW_DATABASE_ID']
    if not re.fullmatch('[0-9a-fA-F]{32}', account) or not re.fullmatch('[0-9a-fA-F-]{36}', database):
        raise ValueError('Invalid review D1 account or database ID.')
    url = f'https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{database}/query'
    request = Request(url, data=json.dumps({'sql': sql, 'params': params}).encode(),
                      headers={'Content-Type': 'application/json',
                               'Authorization': 'Bearer ' + os.environ['PFINDER_REVIEW_D1_TOKEN']})
    with urlopen(request, timeout=30) as response:
        packet = json.load(response)
    if not packet.get('success') or not packet.get('result') or not packet['result'][0].get('success'):
        raise RuntimeError('Private review database query failed.')
    return packet['result'][0]['results']


def snapshot_quote(value):
    return value.strip().replace('\r\n', '\n').replace('\r', '\n')


def checked_paper(item, paper, countries, today):
    doi = canonical_doi(item['doi'])
    if not isinstance(paper, dict) or canonical_doi(paper.get('doi')) != doi:
        raise Ineligible('paper_metadata')
    title = item['title'] or (paper.get('title') or '').strip()
    if not title:
        raise Ineligible('paper_metadata')
    try:
        published = date.fromisoformat(paper.get('publication_date') or '')
    except ValueError:
        raise Ineligible('publication_date') from None
    if not date(2021, 1, 1) <= published <= today:
        raise Ineligible('collection_period')
    if any(int(release[1:5]) > published.year for release in item['matlab_releases'].split(', ') if release):
        raise Ineligible('release_after_publication')
    if paper.get('is_retracted') or not eligible_document(doi, paper.get('type')):
        raise Ineligible('document_type')
    if not countries.intersection(educational_countries(paper)):
        raise Ineligible('affiliation')
    try:
        products = json.loads(item['products_json'])
    except json.JSONDecodeError:
        raise Ineligible('unreadable_products') from None
    quote = snapshot_quote(item['quote'])
    url = item['source_url'].strip()
    try:
        parsed = urlsplit(url)
        valid_source = parsed.scheme in ('https', 'http') and parsed.hostname and not parsed.username and not parsed.password
    except ValueError:
        valid_source = False
    if (not isinstance(products, list) or not products or any(p not in ('MATLAB', 'Simulink') for p in products)
            or not quote or not valid_source or any(c.isspace() for c in url)):
        raise Ineligible('required_evidence')
    row = verified_row(dict(paper, doi=doi, title=title), {}, [quote], [url], [])
    if item['authors']:
        row['authors'] = item['authors'].splitlines()
        row['corresponding_names'] = [name for name in row['corresponding_names'] if name in row['authors']]
    elif not any(row['authors']):
        raise Ineligible('missing_author')
    row.update(products=list(dict.fromkeys(products)), source='Manually verified usage evidence')
    return row


def update_queue(directory, state, item, paper, now, *, preview):
    doi, held = item['doi'], item['verdict'] == 'deferred'
    key = item['checkpoint']
    if key:
        if not re.fullmatch(r'[A-Z]{2}/\d{4}-(?:0[1-9]|1[0-2])\.json', key) or key[:2] not in SEARCH_COUNTRIES:
            raise Ineligible('invalid_checkpoint')
        path = directory / 'backfill' / key
        if path.exists():
            checkpoint = json.loads(path.read_text(encoding='utf-8'))
        elif held and preview:
            # A preview snapshot starts empty. Preserve the original month as a
            # verification queue without copying unrelated checkpoint entries.
            first = date.fromisoformat(key[3:10] + '-01')
            last = first.replace(day=calendar.monthrange(first.year, first.month)[1])
            from tools.backfill import month_state
            checkpoint = month_state(first.isoformat(), last.isoformat(), key[:2])
        elif held:
            raise Ineligible('missing_checkpoint')
        else:
            checkpoint = None
        if checkpoint is not None:
            pending = checkpoint['pending_verification']
            change = held != (doi in pending) or doi in checkpoint.get('negative_dois', {})
            if change:
                checkpoint.get('negative_dois', {}).pop(doi, None)
                if held:
                    pending.setdefault(doi, now.isoformat())
                else:
                    pending.pop(doi, None)
                    checkpoint.get('awaiting_history', {}).pop(doi, None)
                path.parent.mkdir(parents=True, exist_ok=True)
                temp = path.with_suffix('.tmp')
                temp.write_text(json.dumps(checkpoint, indent=2, sort_keys=True) + '\n', encoding='utf-8', newline='\n')
                temp.replace(path)
    daily = state.get('pending_verification', {})
    if held and not key:
        if not paper or canonical_doi(paper.get('doi')) != doi:
            raise Ineligible('missing_queue_metadata')
        state.setdefault('pending_verification', {})[doi] = paper
    elif not held:
        daily.pop(doi, None)
        softcite_queue = state.get('softcite', {}).get('awaiting_review', [])
        if doi in softcite_queue:
            softcite_queue.remove(doi)


def prepare(query, directory, *, preview=False):
    batch = query(QUEUED)
    if not batch:
        return []
    rows, state = read(directory, normalize=False)
    store = SnapshotStore(rows, state)
    controls = store.state.setdefault('manual_review_controls', {})
    now = datetime.now(timezone.utc)
    receipt, changed = [], False
    for item in batch:
        doi, revision, verdict = item['doi'], item['revision'], item['verdict']
        try:
            if not doi or doi != canonical_doi(doi) or doi in EXCLUDED_DOIS:
                raise Ineligible('ineligible_doi')
            key = review_key(doi)
            previous = controls.get(key, {})
            if previous.get('revision', 0) > revision:
                raise Ineligible('newer_decision')
            target = {'confirmed': 'published', 'rejected': 'withheld', 'deferred': 'pending'}.get(verdict)
            if not target:
                raise Ineligible('invalid_decision')
            if previous.get('revision') == revision:
                # A push can succeed before deployment or its acknowledgement.
                current = store.rows.get(doi)
                matches = previous.get('state') == target and (current is not None) == (verdict == 'confirmed')
                if matches and current:
                    matches = (current['products'] == list(dict.fromkeys(json.loads(item['products_json'])))
                               and current['quotes'] == snapshot_quote(item['quote'])
                               and current['evidence_urls'] == [item['source_url'].strip()]
                               and previous.get('matlab_releases', '') == item['matlab_releases']
                               and (not item['title'] or current['title'] == item['title'])
                               and (not item['authors'] or current['authors'] == item['authors'].splitlines()))
                if not matches:
                    raise Ineligible('snapshot_mismatch')
                receipt.append([doi, revision])
                continue
            if doi in store.rows and not previous.get('owned'):
                raise Ineligible('already_published')
            try:
                paper = json.loads(item['paper_json']) if item['paper_json'] else None
            except json.JSONDecodeError:
                raise Ineligible('unreadable_metadata') from None
            if not paper:
                paper = store.state.get('pending_verification', {}).get(doi)
            countries = set((item['countries'] or '').split(',')).intersection(SEARCH_COUNTRIES)
            required_metadata = ('doi', 'publication_date', 'type', 'authorships')
            complete = (isinstance(paper, dict) and all(paper.get(field) for field in required_metadata)
                        and (item['title'] or paper.get('title'))
                        and (item['authors'] or any((author.get('author') or {}).get('display_name')
                                                    for author in paper['authorships'])))
            if verdict == 'confirmed' and not complete and not preview:
                works, warnings = lookup_dois([doi], sorted(countries))
                if warnings:
                    raise Ineligible('lookup_failed')
                paper = works.get(doi) or paper
            if verdict == 'confirmed':
                try:
                    row = checked_paper(item, paper, countries, now.date())
                except (KeyError, TypeError, AttributeError):
                    raise Ineligible('missing_author') from None
            update_queue(directory, store.state, item, paper, now, preview=preview)
            if verdict == 'confirmed':
                existing = store.rows.get(doi)
                if existing:
                    for field in ('fields', 'corresponding_authors', 'contact_checked_date'):
                        row[field] = existing[field]
                else:
                    latest = store.state.setdefault('latest_dois', [])
                    if doi not in latest:
                        latest.append(doi)
                store.save_papers([row], now, manual=True)
                mapping = store.state.get('university_countries', {})
                store.state['university_countries'] = combine_countries(mapping, university_countries([paper]))
            else:
                store.rows.pop(doi, None)
                if doi in store.state.get('latest_dois', []):
                    store.state['latest_dois'].remove(doi)
            controls[key] = {'revision': revision, 'state': target, 'owned': verdict == 'confirmed' or bool(previous.get('owned'))}
            if verdict == 'confirmed' and item['matlab_releases']:
                controls[key]['matlab_releases'] = item['matlab_releases']
            changed = True
            receipt.append([doi, revision])
        except Ineligible as error:
            query(ACK, ('failed', None, str(error), doi, revision))
    if changed:
        write(directory, store.load_papers(), store.state)
    print(f'Review applications checked: {len(batch)}. Ready to acknowledge: {len(receipt)}.')
    return receipt


def acknowledge(query, receipt):
    now = datetime.now(timezone.utc).isoformat()
    for doi, revision in receipt:
        query(ACK, ('applied', now, '', doi, revision))


def local(database, directory):
    directory = Path(directory).resolve()
    for public in (ROOT / 'data', ROOT / '_site'):
        if directory == public or public in directory.parents or directory in public.parents:
            raise ValueError('Choose a separate directory for the local review snapshot.')
    if not Path(database).is_file():
        raise ValueError('Local review database does not exist.')
    directory.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(database, timeout=20)) as db, db:
        # Serialize multiple preview requests across processes as well as threads.
        db.row_factory = sqlite3.Row
        db.execute('BEGIN IMMEDIATE')
        if not (directory / 'collection.json').exists():
            if any(directory.iterdir()):
                raise ValueError('Initialize the preview in an empty directory.')
            write(directory, [], {})

        def query(sql, params=()):
            return db.execute(sql, params).fetchall()

        receipt = prepare(query, directory, preview=True)
        acknowledge(query, receipt)
        return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    preview = commands.add_parser('local')
    preview.add_argument('--database', required=True, type=Path)
    preview.add_argument('--data-dir', required=True, type=Path)
    for name in ('prepare', 'acknowledge'):
        commands.add_parser(name).add_argument('--receipt', required=True, type=Path)
    args = parser.parse_args()
    if args.command == 'local':
        local(args.database, args.data_dir)
        return
    if args.command == 'acknowledge':
        acknowledge(cloud_query, json.loads(args.receipt.read_text(encoding='utf-8')))
        from review.refill import refill
        refill(cloud_query, ROOT / 'data')
        return
    receipt = prepare(cloud_query, ROOT / 'data')
    if receipt and git('status', '--porcelain', '--', 'data'):
        if git('ls-remote', 'origin', 'refs/heads/main').split()[0] != git('rev-parse', 'HEAD'):
            raise RuntimeError('main advanced. Retry the queued applications from latest main.')
        git('config', 'user.name', 'github-actions[bot]')
        git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com')
        git('add', '--', ':(glob)data/papers*.csv*', 'data/collection.json', 'data/backfill')
        git('commit', '-m', 'Apply reviewed paper updates [skip ci]')
        git('push', 'origin', 'HEAD:main')
    args.receipt.write_text(json.dumps(receipt), encoding='utf-8')


if __name__ == '__main__':
    main()
