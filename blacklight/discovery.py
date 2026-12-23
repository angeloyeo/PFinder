"""Discover DOIs in additional indexes and resolve affiliations with OpenAlex."""
import json
import os
import re
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from xml.etree.ElementTree import ParseError

from . import legacy_monitor as legacy
from .discovery_sources import KEYS, SEARCH, citations, fetch
from .filters import SEARCH_COUNTRIES

DOI = re.compile(r'10\.\d{4,9}/\S+', re.I)


def canonical_doi(value):
    if not isinstance(value, str):
        return ''
    suffix = re.sub(r'^(?:https?://(?:dx\.)?doi\.org/|doi:\s*)', '', value.strip(), flags=re.I)
    if DOI.fullmatch(suffix) and '|' not in suffix:
        return 'https://doi.org/' + suffix.lower()
    return ''


def europe_pmc(start, end, countries, cursor='*'):
    terms = ('MATLAB', 'Simulink', 'Simscape', 'Stateflow', 'SimBiology', 'MathWorks',
             '"Embedded Coder"', '"HDL Coder"', '"Signal Processing Toolbox"',
             '"Optimization Toolbox"', '"MATLAB Coder"', '"Simulink Coder"',
             '"Simulink Real-Time"', '"App Designer"')
    expression = ' OR '.join(terms)
    query = f'({expression}) AND OPEN_ACCESS:Y AND FIRST_PDATE:[{start} TO {end}]'
    if len(countries) == 1:
        query += f' AND AFF:"{SEARCH_COUNTRIES[countries[0]]}"'
    data = fetch('https://www.ebi.ac.uk/europepmc/webservices/rest/search',
                 {'query': query, 'format': 'json', 'pageSize': 100, 'cursorMark': cursor})
    rows = data['resultList']['result']
    next_cursor = data.get('nextCursorMark') if len(rows) == 100 else None
    return [row.get('doi') for row in rows], next_cursor if next_cursor != cursor else None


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


def discover(start, end, countries, known, unavailable, seed=None, *, pending=None, cursor=None):
    dois, counts, warnings = {}, {}, []
    sources = ('Europe PMC', 'Crossref', 'Semantic Scholar', *SEARCH)
    if seed:
        sources += ('OpenCitations',)
    if cursor is not None:
        sources = ('Europe PMC',)
    next_cursor = None
    page_read = False
    resolved = True
    for source in sources:
        if source in unavailable:
            continue
        if source in KEYS and not os.environ.get(KEYS[source]):
            warnings.append(f'{source}: configure {KEYS[source]} to enable search')
            unavailable.add(source)
            continue
        products = ('MATLAB OR Simulink',) if source == 'Europe PMC' else ('MATLAB', 'Simulink')
        for product in ((seed,) if source == 'OpenCitations' else products):
            try:
                if source == 'Europe PMC':
                    results, next_cursor = europe_pmc(start, end, countries, cursor or '*')
                    page_read = True
                    if next_cursor and pending is None:
                        warnings.append(f'Europe PMC {start}: limited to first 100 results')
                elif source == 'OpenCitations':
                    results = citations(product)
                else:
                    results = search_index(source, start, end, product)
            except (OSError, ValueError, KeyError, ParseError) as error:
                status = getattr(error, 'code', None)
                warnings.append(f'{source} {start}/{product}: HTTP {status}' if status else
                                f'{source} {start}/{product}: request failed')
                unavailable.add(source)
                break
            counts[source] = counts.get(source, 0) + 1
            for doi in results:
                key = canonical_doi(doi)
                if key and key not in known:
                    dois.setdefault(key.removeprefix('https://doi.org/'), set()).add(source)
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
            resolved = False
            break
        for work in results:
            doi = canonical_doi(work.get('doi'))
            suffix = doi.removeprefix('https://doi.org/')
            if doi.startswith('https://doi.org/') and suffix in dois:
                work['doi'] = doi
                work['discovery_sources'] = sorted(dois[suffix])
                works[doi] = work
    if pending is not None:
        resume = next_cursor if page_read and resolved else (cursor or '*')
        if resume:
            pending.append((start, end, tuple(countries), resume))
    return works, counts, warnings
