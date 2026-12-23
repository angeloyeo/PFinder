"""Discover DOIs in additional indexes and resolve affiliations with OpenAlex."""
import json
import os
import re
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from xml.etree.ElementTree import ParseError

from . import legacy_monitor as legacy
from .discovery_sources import KEYS, SEARCH, citations

DOI = re.compile(r'10\.\d{4,9}/\S+', re.I)


def search_index(source, start, end, product):
    if source in SEARCH:
        return SEARCH[source](start, end, product)
    headers = {'User-Agent': 'PFinder (academic literature discovery)', 'Accept': 'application/json'}
    if source == 'Crossref':
        url = 'https://api.crossref.org/works?'
        params = {'query.bibliographic': product, 'filter': f'from-pub-date:{start},until-pub-date:{end}',
                  'rows': 40, 'select': 'DOI'}
        if os.environ.get('CROSSREF_MAILTO'):
            params['mailto'] = os.environ['CROSSREF_MAILTO']
    else:
        url = 'https://api.semanticscholar.org/graph/v1/paper/search/bulk?'
        params = {'query': product, 'publicationDateOrYear': f'{start}:{end}', 'fields': 'externalIds'}
        if os.environ.get('SEMANTIC_SCHOLAR_API_KEY'):
            headers['x-api-key'] = os.environ['SEMANTIC_SCHOLAR_API_KEY']
    with urlopen(Request(url + urlencode(params), headers=headers), timeout=12) as response:
        data = json.load(response)
    if source == 'Crossref':
        return [row.get('DOI') for row in data['message']['items']]
    return [(row.get('externalIds') or {}).get('DOI') for row in data['data'][:40]]


def discover(start, end, countries, known, unavailable, seed=None):
    dois, counts, warnings = {}, {}, []
    sources = ('Crossref', 'Semantic Scholar', *SEARCH)
    if seed:
        sources += ('OpenCitations',)
    for source in sources:
        if source in unavailable:
            continue
        if source in KEYS and not os.environ.get(KEYS[source]):
            warnings.append(f'{source}: configure {KEYS[source]} to enable search')
            unavailable.add(source)
            continue
        for product in ((seed,) if source == 'OpenCitations' else ('MATLAB', 'Simulink')):
            try:
                results = citations(product) if source == 'OpenCitations' else search_index(source, start, end, product)
            except (OSError, ValueError, KeyError, ParseError) as error:
                status = getattr(error, 'code', None)
                warnings.append(f'{source} {start}/{product}: HTTP {status}' if status else
                                f'{source} {start}/{product}: request failed')
                unavailable.add(source)
                break
            counts[source] = counts.get(source, 0) + 1
            for doi in results:
                if isinstance(doi, str):
                    doi = re.sub(r'^(?:https?://(?:dx\.)?doi\.org/|doi:\s*)', '', doi.strip(), flags=re.I)
                if isinstance(doi, str) and DOI.fullmatch(doi) and '|' not in doi:
                    key = doi.lower()
                    if 'https://doi.org/' + key not in known:
                        dois.setdefault(key, set()).add(source)
    works = {}
    keys = list(dois)
    for offset in range(0, len(keys), 40):
        batch = keys[offset:offset+40]
        params = {'filter': 'doi:' + '|'.join(batch) + ',authorships.countries:' +
                  '|'.join(c.lower() for c in countries), 'per-page': len(batch)}
        if os.environ.get('OPENALEX_API_KEY'):
            params['api_key'] = os.environ['OPENALEX_API_KEY']
        response = legacy.request('https://api.openalex.org/works?' + urlencode(params), cache=False)
        try:
            results = json.loads(response['body'])['results']
        except (ValueError, KeyError):
            warnings.append(f'Supplementary DOI affiliation lookup failed for {start}')
            break
        for work in results:
            doi = (work.get('doi') or '').lower()
            suffix = doi.removeprefix('https://doi.org/')
            if doi.startswith('https://doi.org/') and suffix in dois:
                work['discovery_sources'] = sorted(dois[suffix])
                works[doi] = work
    return works, counts, warnings
