"""Adapters for additional literature indexes used during the daily refresh."""
import json
import os
import re
import time
from urllib.parse import urlencode, quote
from urllib.request import Request, urlopen
from xml.etree import ElementTree

KEYS = {'Scopus': 'SCOPUS_API_KEY', 'CORE': 'CORE_API_KEY',
        'IEEE Xplore': 'IEEE_XPLORE_API_KEY', 'Springer Nature': 'SPRINGER_NATURE_API_KEY'}
SOURCES = ('arXiv', 'Scopus', 'OpenAIRE', 'CORE', 'PubMed', 'DataCite')
DOI_TEXT = re.compile(r'10\.\d{4,9}/\S+', re.I)


def fetch(url, params=None, headers=None, xml=False):
    request = Request(url + ('?' + urlencode(params) if params else ''), headers={
        'User-Agent': 'PFinder (academic literature discovery)',
        'Accept': 'application/xml' if xml else 'application/json',
        **(headers or {}),
    })
    with urlopen(request, timeout=12) as response:
        return ElementTree.fromstring(response.read(4_000_000)) if xml else json.load(response)


def arxiv(start, end, product):
    # The arXiv API asks clients to space consecutive requests at least three seconds apart.
    time.sleep(3)
    dates = f"{start.replace('-', '')}0000 TO {end.replace('-', '')}2359"
    data = fetch('https://export.arxiv.org/api/query', {
        'search_query': f'(ti:{product} OR abs:{product}) AND submittedDate:[{dates}]',
        'max_results': 25,
    }, xml=True)
    dois = []
    for entry in data.findall('{*}entry'):
        versioned_id = entry.findtext('{*}id', '').split('/abs/')[-1]
        arxiv_id = re.sub(r'v\d+$', '', versioned_id)
        if arxiv_id:
            dois.append('10.48550/arXiv.' + arxiv_id)
        dois.append(entry.findtext('{*}doi'))
    return dois


def scopus(start, end, product):
    data = fetch('https://api.elsevier.com/content/search/scopus', {
        'query': f'TITLE-ABS-KEY({product}) AND PUBYEAR > {int(start[:4])-1} AND PUBYEAR < {int(end[:4])+1}',
        'count': 25,
        'field': 'prism:doi,prism:coverDate',
    }, {'X-ELS-APIKey': os.environ[KEYS['Scopus']]})
    return [row.get('prism:doi') for row in data['search-results']['entry']
            if start <= row.get('prism:coverDate', '') <= end]


def openaire(start, end, product):
    data = fetch('https://api.openaire.eu/search/publications', {
        'title': product, 'fromDateAccepted': start, 'toDateAccepted': end, 'size': 25,
    }, xml=True)
    return [node.text.strip() for node in data.findall('.//{*}pid')
            if node.attrib.get('classid', '').lower() == 'doi' and node.text]


def core(start, end, product):
    data = fetch('https://api.core.ac.uk/v3/search/works', {
        'q': f'{product} AND yearPublished:[{start[:4]} TO {end[:4]}]', 'limit': 25,
    }, {'Authorization': 'Bearer ' + os.environ[KEYS['CORE']]})
    return [row.get('doi') for row in data['results']]


def pubmed(start, end, product):
    base = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/'
    params = {'db': 'pubmed', 'tool': 'PFinder'}
    if os.environ.get('NCBI_API_KEY'):
        params['api_key'] = os.environ['NCBI_API_KEY']
    data = fetch(base + 'esearch.fcgi', {
        **params, 'term': f'{product}[Title/Abstract]', 'datetype': 'pdat',
        'mindate': start.replace('-', '/'), 'maxdate': end.replace('-', '/'),
        'retmode': 'json', 'retmax': 25,
    })
    ids = data['esearchresult']['idlist']
    if not ids:
        return []
    time.sleep(0.34)
    records = fetch(base + 'efetch.fcgi', {**params, 'id': ','.join(ids), 'retmode': 'xml'}, xml=True)
    return [node.text for node in records.findall(".//PubmedData/ArticleIdList/ArticleId[@IdType='doi']")]


def datacite(start, end, product):
    data = fetch('https://api.datacite.org/dois', {
        'query': f'titles.title:{product} AND publicationYear:[{start[:4]} TO {end[:4]}]',
        'resource-type-id': 'text', 'page[size]': 25, 'fields[dois]': 'doi',
    })
    return [row['id'] for row in data['data']]


SEARCH = dict(zip(SOURCES, (arxiv, scopus, openaire, core, pubmed, datacite)))


def ieee(start, end, product):
    data = fetch('https://ieeexploreapi.ieee.org/api/v1/search/articles', {
        'apikey': os.environ[KEYS['IEEE Xplore']], 'querytext': product,
        'start_year': start[:4], 'end_year': end[:4], 'max_records': 100, 'format': 'json',
    })
    return [article.get('doi') for article in data.get('articles', [])]


def springer(start, end, product):
    data = fetch('https://api.springernature.com/meta/v2/json', {
        'api_key': os.environ[KEYS['Springer Nature']],
        'q': f'{product} onlinedatefrom:{start} onlinedateto:{end}', 'p': 100,
    })
    return [record.get('doi') for record in data['records']]


SEARCH.update({'IEEE Xplore': ieee, 'Springer Nature': springer})


def citations(seed):
    key = os.environ.get('OPENCITATIONS_ACCESS_TOKEN')
    headers = {'authorization': key} if key else {}
    rows = fetch('https://api.opencitations.net/index/v2/citations/doi:' + quote(seed, safe='/'), headers=headers)
    return [match.group() for row in rows[:25]
            for match in DOI_TEXT.finditer(row.get('citing', ''))]
