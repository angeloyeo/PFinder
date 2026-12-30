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


def lookup_dois(dois, countries, *, lookup_failures=None):
    """Resolve canonical DOIs through OpenAlex without losing a failed batch."""
    works, warnings = {}, []
    for offset in range(0, len(dois), 40):
        batch = dois[offset:offset + 40]
        suffixes = [key.removeprefix('https://doi.org/') for key in batch]
        params = {'filter': 'doi:' + '|'.join(suffixes) + ',authorships.countries:' +
                  '|'.join(c.lower() for c in countries), 'per-page': len(batch)}
        if os.environ.get('OPENALEX_API_KEY'):
            params['api_key'] = os.environ['OPENALEX_API_KEY']
        response = legacy.request('https://api.openalex.org/works?' + urlencode(params), cache=False)
        try:
            results = json.loads(response['body'])['results']
        except (ValueError, KeyError):
            warnings.append('Supplementary DOI affiliation lookup failed')
            if lookup_failures is not None:
                lookup_failures.update(dict.fromkeys(batch, 'metadata_lookup_failed'))
                lookup_failures.update(dict.fromkeys(dois[offset + len(batch):], 'metadata_lookup_interrupted'))
            break
        for work in results:
            doi = canonical_doi(work.get('doi'))
            if doi in batch:
                work['doi'] = doi
                works[doi] = work
    return works, warnings


def discover(start, end, countries, known, unavailable, seed=None, *, pending=None, cursor=None):
    dois, counts, warnings = {}, {}, []
    sources = ('Europe PMC', 'Crossref', 'Semantic Scholar', *SEARCH)
    if seed:
        sources += ('OpenCitations',)
    if cursor is not None:
        sources = ('Europe PMC',)
    next_cursor = None
    page_read = False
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
    works, lookup_errors = lookup_dois(['https://doi.org/' + suffix for suffix in dois], countries)
    warnings.extend(lookup_errors)
    for doi, work in works.items():
        work['discovery_sources'] = sorted(dois[doi.removeprefix('https://doi.org/')])
    if pending is not None:
        if lookup_errors:
            # Replay all sources that contributed the unresolved DOI batch.
            pending.append((start, end, tuple(countries), cursor))
        elif not page_read or next_cursor:
            pending.append((start, end, tuple(countries), next_cursor or cursor or '*'))
    return works, counts, warnings
