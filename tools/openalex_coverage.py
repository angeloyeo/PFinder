"""Refresh and render the FAQ's OpenAlex comparison population."""
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from blacklight.discovery import canonical_doi
from blacklight.filters import SEARCH_COUNTRIES

START = '2021-01-01'
FILENAME = 'openalex-coverage.json'


def refresh(directory=ROOT / 'data'):
    key = os.environ.get('OPENALEX_API_KEY')
    if not key:
        raise SystemExit('OpenAlex API key is unavailable.')
    now = datetime.now(timezone.utc)
    through = (now.date() - timedelta(days=1)).isoformat()
    countries = '|'.join(code.lower() for code in sorted(SEARCH_COUNTRIES))
    filters = (f'from_publication_date:{START},to_publication_date:{through},'
               f'authorships.countries:{countries},type:article|conference-paper')
    query = urlencode({'filter': filters, 'per-page': 1, 'select': 'id'})
    request = Request('https://api.openalex.org/works?' + query,
                      headers={'Authorization': 'Bearer ' + key})
    try:
        with urlopen(request, timeout=30) as response:
            count = json.load(response)['meta']['count']
    except HTTPError as error:
        raise SystemExit(f'OpenAlex population query returned HTTP {error.code}.') from None
    if type(count) is not int or count <= 0:
        raise ValueError('OpenAlex did not return a positive work count.')
    payload = {'count': count, 'start': START, 'through': through, 'checked_at': now.isoformat()}
    path = directory / FILENAME
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(payload, indent=2) + '\n', encoding='utf-8')
    temporary.replace(path)
    print(f'OpenAlex article and conference-paper count through {through}: {count:,}')


def faq_coverage(rows, directory):
    path = directory / FILENAME
    if not path.exists():
        return None
    population = json.loads(path.read_text(encoding='utf-8'))
    published = {canonical_doi(row['doi']) for row in rows} - {''}
    pending, negative = set(), set()
    for code in SEARCH_COUNTRIES:
        for checkpoint in (directory / 'backfill' / code).glob('*.json'):
            state = json.loads(checkpoint.read_text(encoding='utf-8'))
            pending.update(canonical_doi(doi) for doi in state.get('pending_verification', {}))
            negative.update(canonical_doi(doi) for doi in state.get('negative_dois', {}))
    candidates = (published | pending | negative) - {''}
    awaiting = pending - published - {''}
    other = candidates - published - awaiting
    return {**population, 'other_unpublished': len(other), 'published': len(published), 'candidates': len(candidates),
            'awaiting_verification': len(awaiting),
            'awaiting_percent': 100 * len(awaiting) / len(candidates) if candidates else None,
            'country_codes': ', '.join(sorted(SEARCH_COUNTRIES)),
            'published_percent': 100 * len(published) / len(candidates) if candidates else None,
            'candidate_share': 100 * len(candidates) / population['count']}


if __name__ == '__main__':
    refresh()
