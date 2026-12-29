"""Collect a bounded J-STAGE review list independently of OpenAlex."""
import json
import time
from datetime import date
from pathlib import Path
from urllib.parse import quote, urlencode, urlparse
from urllib.request import urlopen
from xml.etree import ElementTree as ET

from .discovery import canonical_doi
from .snapshot import read

API = 'https://api.jstage.jst.go.jp/searchapi/do'
DOI_BATCH = 10


def fetch(url):
    time.sleep(0.6)
    with urlopen(url, timeout=15) as response:
        return response.read(2_000_000)


def candidates(year, archived, request=fetch):
    found = {}
    for term in ('MATLAB', 'Simulink'):
        params = dict(service=3, keyword=term, pubyearfrom=year, pubyearto=year, count=30)
        feed = ET.fromstring(request(API + '?' + urlencode(params)))
        if feed.findtext('{*}result/{*}status') != '0':
            raise ValueError('J-STAGE returned a search error')
        for entry in feed.findall('{*}entry'):
            doi = canonical_doi(entry.findtext('{*}doi'))
            url = entry.findtext('{*}id', '')
            if (not doi or doi in archived or entry.findtext('{*}pubyear') != str(year)
                    or urlparse(url).scheme != 'https' or urlparse(url).hostname != 'www.jstage.jst.go.jp'):
                continue
            row = found.setdefault(doi, dict(doi=doi, title=entry.findtext('{*}title', ''), url=url, year=year,
                source='J-STAGE', keywords=[], review_status='pending'))
            row['keywords'].append(term)
    return list(found.values())


def add_registrars(rows, request=fetch):
    for offset in range(0, len(rows), DOI_BATCH):
        batch = rows[offset:offset + DOI_BATCH]
        identifiers = ','.join(quote(row['doi'].removeprefix('https://doi.org/'), safe='/') for row in batch)
        results = json.loads(request('https://doi.org/ra/' + identifiers))
        agencies = {canonical_doi(item.get('DOI')): item.get('RA', '') for item in results}
        for row in batch:
            row['registration_agency'] = agencies.get(row['doi'], '')


def main():
    rows, _ = read()
    archived = {canonical_doi(row['doi']) for row in rows}
    current_year = date.today().year
    pending = {}
    for year in (current_year - 1, current_year):
        pending.update((row['doi'], row) for row in candidates(year, archived))
    pending = list(pending.values())
    try:
        add_registrars(pending)
    except (OSError, ValueError) as error:
        print(f'DOI registration agency lookup incomplete: {type(error).__name__}')
    output = Path('.cache/jstage-review.json')
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(pending, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'J-STAGE candidates awaiting review: {len(pending)}')


if __name__ == '__main__':
    main()
