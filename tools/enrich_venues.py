"""Export PFinder venues and incrementally fill missing OpenAlex metadata."""
import argparse
import csv
import json
import os
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import urlopen


def canonical(value):
    value = value.strip().lower()
    for prefix in ('https://doi.org/', 'http://doi.org/', 'https://dx.doi.org/', 'doi:'):
        if value.startswith(prefix):
            return value[len(prefix):].strip()
    return value


def inventory(data):
    rows = {}
    for path in sorted(data.glob('backfill/??/????-??.json')):
        checkpoint = json.loads(path.read_text(encoding='utf-8'))
        for field, status in [('negative_dois', 'unpublished'), ('pending_verification', 'awaiting')]:
            for value in checkpoint.get(field, {}):
                doi = canonical(value)
                if doi not in rows or status == 'awaiting':
                    rows[doi] = (status, checkpoint['start'][:4], '')
    for path in sorted(data.glob('papers*.csv')):
        with path.open(encoding='utf-8-sig', newline='') as source:
            for row in csv.DictReader(source):
                doi = canonical(row.get('doi', ''))
                if doi:
                    rows[doi] = ('published', row.get('publication_date', '')[:4], row.get('journal', ''))
    return {doi: row for doi, row in rows.items() if doi.startswith('10.') and '/' in doi}


def fetch(params, key):
    query = urlencode({**params, 'api_key': key})
    # Avoid logging request URLs or HTTP exception details containing the key.
    with urlopen('https://api.openalex.org/works?' + query, timeout=30) as response:
        quota = {name: response.headers[name] for name in (
            'X-RateLimit-Remaining', 'X-RateLimit-Remaining-USD', 'X-RateLimit-Reset'
        ) if name in response.headers}
        return json.load(response), quota


def enrich(rows, cache, key, limit):
    pending = sorted(set(rows) - set(cache), key=lambda doi: (rows[doi][0], doi))
    batches = 0
    while pending and batches < limit:
        batch = []
        while pending and len(batch) < 50:
            next_doi = pending[-1]
            encoded = urlencode({'filter': 'doi:' + '|'.join([*batch, next_doi])})
            if batch and len(encoded) > 5500:
                break
            batch.append(pending.pop())
        try:
            result, quota = fetch({'filter': 'doi:' + '|'.join(batch),
                                   'select': 'doi,primary_location', 'per_page': len(batch)}, key)
        except HTTPError as error:
            if error.code == 429:
                print('OpenAlex returned HTTP 429. Saved results will be reused on the next run.')
                break
            raise RuntimeError(f'OpenAlex returned HTTP {error.code}') from None
        except (OSError, ValueError):
            raise RuntimeError('OpenAlex request or response failed') from None
        for doi in batch:
            cache[doi] = {'lookup_status': 'not_indexed'}
        for work in result['results']:
            doi = canonical(work.get('doi') or '')
            if doi not in batch:
                continue
            source = ((work.get('primary_location') or {}).get('source') or {})
            cache[doi] = {
                'venue': source.get('display_name') or '',
                'source_id': source.get('id') or '',
                'source_type': source.get('type') or '',
                'host_organization': source.get('host_organization_name') or '',
                'host_organization_id': source.get('host_organization') or '',
                'issn_l': source.get('issn_l') or '',
                'lookup_status': 'matched' if source.get('display_name') else 'source_missing',
            }
        batches += 1
        if batches == 1 or batches % 50 == 0:
            print(f'Authenticated OpenAlex quota headers after request {batches}: {quota}', flush=True)
        time.sleep(0.2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data', type=Path, default=Path('data'))
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--max-requests', type=int, default=300)
    args = parser.parse_args()
    if args.max_requests < 0:
        parser.error('--max-requests must be nonnegative')
    rows = inventory(args.data)
    args.output.mkdir(parents=True, exist_ok=True)
    path = args.output / 'openalex-venues.json'
    cache = json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
    key = os.environ.get('OPENALEX_API_KEY')
    if args.max_requests and not key:
        raise SystemExit('Authenticated enrichment requires the existing OPENALEX_API_KEY.')
    try:
        if args.max_requests:
            enrich(rows, cache, key, args.max_requests)
    finally:
        pending_path = path.with_suffix('.tmp')
        pending_path.write_text(json.dumps(cache, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        pending_path.replace(path)
        columns = ['venue', 'source_id', 'source_type', 'host_organization', 'host_organization_id', 'issn_l', 'lookup_status']
        with (args.output / 'doi-venues.csv').open('w', encoding='utf-8', newline='') as file:
            writer = csv.writer(file)
            writer.writerow(['doi', 'pfinder_status', 'year', 'pfinder_venue', *columns])
            for doi, values in sorted(rows.items()):
                metadata = cache.get(doi, {'lookup_status': 'pending'})
                writer.writerow([doi, *values, *(metadata.get(col, '') for col in columns)])
        print(f'{len(rows)} DOI rows, {sum(doi in cache for doi in rows)} looked up, '
              f'{sum(bool(cache.get(doi, {}).get("venue")) for doi in rows)} with OpenAlex venue.')


if __name__ == '__main__':
    main()
