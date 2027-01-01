"""Build the static search website from the validated CSV snapshot."""
import gzip
import json
import os
import re
import hashlib
import shutil
import subprocess
import sys
from collections import Counter, defaultdict
from calendar import monthrange
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

from jinja2 import Environment, FileSystemLoader, select_autoescape
ROOT = Path(__file__).resolve().parents[1]
ORDER_RESEARCHER_PAGES = ROOT / 'static/researcher-pages.js'
sys.path.insert(0, str(ROOT))
from blacklight.snapshot import read, snapshot_files
from tools.d1_revision import search_revision
from tools.openalex_coverage import faq_coverage
from blacklight.research_topics import topic_archive
from blacklight.filters import COUNTRIES, SEARCH_COUNTRIES, FIELDS


def archive_distribution(rows):
    published = defaultdict(Counter)
    fields = defaultdict(Counter)
    for row in rows:
        month = row['publication_date'][:7]
        published[month]['papers'] += 1
        published[month]['matlab'] += 'MATLAB' in row['products']
        published[month]['simulink'] += 'Simulink' in row['products']
        published[month]['both'] += {'MATLAB', 'Simulink'}.issubset(row['products'])
        for field in set(row['fields']) or {'Unclassified'}:
            counts = fields[month, field]
            counts['papers'] += 1
            counts['matlab'] += 'MATLAB' in row['products']
            counts['simulink'] += 'Simulink' in row['products']
            counts['both'] += {'MATLAB', 'Simulink'}.issubset(row['products'])
    return {
        'published': [{'month': month, **counts} for month, counts in sorted(published.items())],
        'field_months': {'published': [
            {'month': month, 'field': field, **counts}
            for (month, field), counts in sorted(fields.items())
        ]},
    }

def affiliation_rankings(rows, university_countries):
    """Count each verified DOI once per country and mapped institution."""
    country_counts = defaultdict(Counter)
    account_counts = {code: defaultdict(Counter) for code in SEARCH_COUNTRIES}
    for row in rows:
        countries = set(row['countries']) & SEARCH_COUNTRIES.keys()
        day = row['publication_date']
        products = row['products']
        contribution = {'all': 1, 'matlab': int('MATLAB' in products),
                        'simulink': int('Simulink' in products),
                        'both': int({'MATLAB', 'Simulink'}.issubset(products))}
        for country in countries:
            country_counts[day, country].update(contribution)
        for name in set(row['universities']):
            for country in countries.intersection(university_countries.get(name, ())):
                account_counts[country][day, name].update(contribution)
    return country_counts, account_counts


def write_affiliation_rankings(output, rows, university_countries):
    countries, accounts = affiliation_rankings(rows, university_countries)
    directory = output / 'data' / 'affiliation-rankings'
    directory.mkdir(parents=True, exist_ok=True)

    def write_counts(filename, counts, ids=None):
        payload = {'counts': [
            [day, ids[label] if ids is not None else label, total['all'], total['matlab'], total['simulink'], total['both']]
            for (day, label), total in sorted(counts.items())
        ]}
        if ids is not None:
            payload['accounts'] = list(ids)
        (directory / filename).write_text(
            json.dumps(payload, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')

    write_counts('countries.json', countries)
    for country, counts in accounts.items():
        names = sorted({name for _, name in counts})
        write_counts(country + '.json', counts, {name: index for index, name in enumerate(names)})


def researcher_papers(rows, cache_dir):
    """Project verified papers and their OpenAlex author affiliations."""
    eligible = {row['doi'].lower(): row for row in rows}
    authorships = json.loads((ROOT / "data/researcher-authorships.json").read_text(encoding="utf-8"))
    works = {}
    if cache_dir:
        for path in sorted(Path(cache_dir).glob('*.json')):
            try:
                cached = json.loads(path.read_text(encoding='utf-8'))
                if not cached.get('url', '').startswith('https://api.openalex.org/works'):
                    continue
                body = json.loads(cached['body'])
                for work in body.get('results', [body]):
                    doi = (work.get('doi') or '').lower()
                    if doi in eligible and work.get('authorships'):
                        works[doi] = work
            except (KeyError, ValueError, OSError):
                continue
    for doi, work in works.items():
        row = eligible[doi]
        authors = []
        for authorship in work['authorships']:
            author = authorship.get('author', {})
            identity = author.get('id') or ''
            name = author.get('display_name') or ''
            if not re.fullmatch(r'https://openalex.org/A[0-9]+', identity) or not name:
                continue
            affiliations = [(institution['display_name'], institution['country_code'])
                            for institution in authorship.get('institutions', [])
                            if institution.get('type') == 'education'
                            and institution.get('display_name') in row['universities']
                            and institution.get('country_code') in row['countries']]
            if affiliations:
                authors.append([identity, name, sorted(set(affiliations))])
        if authors:
            authorships[doi] = authors
    papers = []
    for doi, row in eligible.items():
        authors = [[identity, name, [[university, country] for university, country in affiliations
                    if university in row['universities'] and country in row['countries']]]
                   for identity, name, affiliations in authorships.get(doi, [])]
        authors = [author for author in authors if author[2]]
        if authors:
            papers.append([row['publication_date'], row['doi'], row['title'], authors, row['fields'], row['products']])
    papers.sort(key=lambda paper: (paper[0], paper[1]), reverse=True)
    return {'eligible_papers': len(eligible), 'papers': papers}


def write_network_papers(directory, rows, papers):
    """Group frequent collaborators' papers together. Keep original order for title sort ties."""
    directory.mkdir(parents=True, exist_ok=True)
    authors = {paper[1]: [author[0] for author in paper[3]] for paper in papers}
    counts = Counter(identity for ids in authors.values() for identity in ids)
    records = [(i, row) for i, row in enumerate(rows) if row['doi'] in authors]
    records.sort(key=lambda pair: max(authors[pair[1]['doi']], key=counts.get))
    chunks = {}
    for start in range(0, len(records), 24):
        chunk = start // 24
        batch = records[start:start + 24]
        chunks.update((row['doi'], chunk) for _, row in batch)
        (directory / f'{chunk}.json').write_text(
            json.dumps(batch, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    return chunks


def write_researcher_group_pages(directory, code, researchers, field_counts, papers, candidates, chunks):
    groups = defaultdict(list)
    for date, doi, title, ids, fields in papers:
        for field in sorted(set(fields or ['Unclassified'])):
            groups[field].append((date, doi, title, ids, fields))

    ordering = {}
    details = {}
    for field, field_papers in groups.items():
        neighbors = defaultdict(set)
        counts = Counter()
        latest = {}
        author_papers = defaultdict(list)
        for index, (date, doi, title, ids, fields) in enumerate(field_papers):
            for identity in ids:
                counts[identity] += 1
                neighbors[identity].update(ids - {identity})
                latest.setdefault(identity, (date, doi, title))
                author_papers[identity].append(index)
        ordering[field] = [[identity, researchers[identity][1], counts[identity], sorted(neighbors[identity])]
                           for identity in counts]
        details[field] = (counts, neighbors, latest, author_papers)

    # Run the same ordering and collation as the browser, including tie breaks.
    ordered = json.loads(subprocess.run(
        ['node', '-e', '''
const fs = require('node:fs');
const order = require(process.argv[1]);
const groups = JSON.parse(fs.readFileSync(0, 'utf8'));
for (const [field, rows] of Object.entries(groups)) {
  const members = rows.map(([id, name, paperCount]) => ({id, name, paperCount}));
  const neighbors = new Map(rows.map(([id, , , ids]) => [id, new Set(ids)]));
  groups[field] = [96, 240].map(size =>
    order(members, size, new Set(), neighbors).map(member => member.id));
}
process.stdout.write(JSON.stringify(groups));
''', str(ORDER_RESEARCHER_PAGES)],
        input=json.dumps(ordering), text=True, capture_output=True, check=True).stdout)

    manifest = {}
    for index, (field, field_papers) in enumerate(sorted(groups.items())):
        counts, neighbors, latest, author_papers = details[field]
        locations = {}
        manifest[field] = [index, len(counts), locations]
        for size, identities in zip((96, 240), ordered[field]):
            for start in range(0, len(identities), size):
                ids = identities[start:start + size]
                page_ids = set(ids)
                for identity in page_ids & candidates:
                    locations.setdefault(identity, {})[size] = start // size
                # Preserve DOI links and counts for the whole field for researchers on this page.
                selected_papers = sorted({paper for identity in ids for paper in author_papers[identity]})
                projected = [[sorted(field_papers[paper][3] & page_ids), field_papers[paper][1],
                              chunks[field_papers[paper][1]]]
                             for paper in selected_papers]
                members = [[*researchers[identity], counts[identity], latest[identity],
                            list(field_counts[identity]), len(neighbors[identity])]
                           for identity in ids]
                path = directory / code / str(index) / str(size) / f'{start // size}.json'
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps({'researchers': members, 'papers': projected},
                                           ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    return manifest


def write_researcher_networks(output, papers, revision, chunks):
    directory = output / 'data' / 'researcher-networks' / revision
    directory.mkdir(parents=True, exist_ok=True)
    now = datetime.now(timezone.utc)
    first = now.year * 12 + now.month - 1 - 59
    start = f'{first // 12:04d}-{first % 12 + 1:02d}-01'
    end = f'{now.year:04d}-{now.month:02d}-{monthrange(now.year, now.month)[1]}'

    def write_network(filename, data):
        (directory / filename).write_text(
            json.dumps(data, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')

    by_country = defaultdict(list)
    for date, doi, title, authors, fields, products in papers:
        local_authors = defaultdict(list)
        for identity, name, affiliations in authors:
            local = defaultdict(list)
            for university, country in affiliations:
                if country in SEARCH_COUNTRIES:
                    local[country].append((university, country))
            for country, institutions in local.items():
                local_authors[country].append([identity, name, institutions])
        for country, authors in local_authors.items():
            by_country[country].append([date, doi, title, authors, fields, products])

    for code, scoped in [('all', papers), *sorted(by_country.items())]:
        if code != 'all':
            write_network(f'{code}.json', {'papers': scoped, 'chunks': [chunks[p[1]] for p in scoped]})
        researchers = {}
        field_counts = defaultdict(Counter)
        connections = []
        for date, doi, title, authors, fields, _ in scoped:
            if not start <= date <= end:
                continue
            ids = set()
            for identity, name, affiliations in authors:
                if identity in ids:
                    continue
                ids.add(identity)
                if identity not in researchers:
                    institutions = list(dict.fromkeys(university for university, _ in affiliations))
                    researchers[identity] = [identity, name, institutions, date, doi, title, 0]
                researchers[identity][-1] += 1
                field_counts[identity].update(fields)
            connections.append((date, doi, title, ids, fields))
        ranked = sorted(researchers.values(), key=lambda researcher: -researcher[-1])
        seen = Counter()
        candidates = set()
        for rank, researcher in enumerate(ranked):
            identity = researcher[0]
            field = min(field_counts[identity],
                        key=lambda name: (-field_counts[identity][name], name.casefold()),
                        default='Unclassified')
            researcher.append(field)
            if rank < 240 or seen[field] < 6:
                candidates.add(identity)
            seen[field] += 1
        edges = [[sorted(ids & candidates), doi, chunks[doi]] for _, doi, _, ids, _ in connections if ids & candidates]
        groups = write_researcher_group_pages(directory, code, researchers, field_counts, connections, candidates, chunks)
        write_network(f'{code}-overview.json',
                      {'from': start, 'to': end, 'total': len(ranked),
                       'researchers': [row for row in ranked if row[0] in candidates],
                       'papers': edges, 'groups': groups})
    return sorted(by_country)


DATE_CHUNK_SIZE = 24


TEXT_BLOCK = 4096
UNIVERSITY_BUCKETS = 512


def write_index(directory, key, data):
    payload = json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode()
    (directory / f'{key}.bin').write_bytes(gzip.compress(payload, compresslevel=3, mtime=0))


def write_topic_indexes(directory, rows, ordered, topics, locations, universities, network):
    """Index filters and pointers to existing country pages, without copying paper text."""
    directory.mkdir(parents=True, exist_ok=True)
    university_ids = {name: i for i, name in enumerate(universities)}
    field_ids = {name: i for i, name in enumerate([*FIELDS, 'Unclassified'])}
    tags = {paper['doi']: paper['topics'] for paper in topics['papers']}
    # Match JS string comparison and stable title ties without sending titles or timestamps.
    by_title = sorted(rows, key=lambda row: row['title'].lower().encode('utf-16-be'))
    by_seen = sorted(rows, key=lambda row: (row.get('discovered_at') or '', row['doi']), reverse=True)
    title_rank = {row['doi']: i for i, row in enumerate(by_title)}
    seen_rank = {row['doi']: i for i, row in enumerate(by_seen)}
    write_index(directory, 'catalog', topics['catalog'])
    indexes = defaultdict(list)
    for field in field_ids.values():
        indexes[f'field-{field}'] = []
    indexes['all'] = []
    indexes['network'] = []
    text = []
    for rank, row in enumerate(ordered):
        doi = row['doi']
        fields = row['fields'] or ['Unclassified']
        # Country files store six rows in index.json, then fixed-size chunks.
        code, position = locations.get(doi, (None, row))
        ref = [code, position, row['publication_date'], row['products'], row['countries'],
               [field_ids[name] for name in fields], [university_ids[name] for name in row['universities']],
               row.get('first_author_countries', []), row.get('corresponding_author_countries', []),
               (row.get('discovered_at') or '')[:10], title_rank[doi], seen_rank[doi], doi, rank, tags.get(doi),
               row.get('matlab_releases', [])]
        indexes['all'].append(ref)
        if doi in network:
            indexes['network'].append(ref)
        for country in set(row['countries']).intersection(SEARCH_COUNTRIES):
            indexes[f'country-{country}'].append(ref)
        for bucket in {i % UNIVERSITY_BUCKETS for i in ref[6]}:
            indexes[f'university-{bucket}'].append(ref)
        text.append(' '.join(value or '' for value in (
            row['title'], row['journal'], doi, row.get('quotes'), row.get('affiliations'),
            *row['authors'], *row['universities'], *row['fields'])).lower())
        if len(text) == TEXT_BLOCK or rank == len(ordered) - 1:
            write_index(directory, f'text-{rank // TEXT_BLOCK}', text)
            text = []
        for field in set(fields):
            indexes[f'field-{field_ids[field]}'].append(ref)
        for topic in tags.get(doi, ()):
            if re.fullmatch(r'T[0-9]+', topic):
                indexes[topic].append(ref)
    for key, refs in indexes.items():
        label = topics['catalog'].get(key, {}).get('name', '')
        write_index(directory, key, {'label': label, 'rows': refs})



def write_date_pages(directory, ordered, dashboard=None):
    """Write a complete country index or a sparse one for worldwide searches."""
    chunk_size = DATE_CHUNK_SIZE
    dates = Counter(row['publication_date'] for row in ordered)
    index = {'days': list(dates.items()), 'first': ordered[:6], 'chunk_size': chunk_size}
    starts = range(6, len(ordered), chunk_size)
    if dashboard is None:
        # Cache the first four pages at every month boundary. A page may span two chunks.
        chunks = set()
        for i, row in enumerate(ordered):
            if i and row['publication_date'][:7] == ordered[i - 1]['publication_date'][:7]:
                continue
            first = max(0, (i - 6) // chunk_size)
            last = (i + chunk_size - 1 - 6) // chunk_size
            chunks.update(range(first, last + 1))
        index['chunks'] = sorted(chunk for chunk in chunks if chunk < len(starts))
        starts = [starts[chunk] for chunk in index['chunks']]
    else:
        index['dashboard'] = dashboard
    (directory / 'index.json').write_text(
        json.dumps(index, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    for start in starts:
        (directory / f'{(start - 6) // chunk_size}.json').write_text(
            json.dumps(ordered[start:start + chunk_size], ensure_ascii=False,
                       separators=(',', ':')), encoding='utf-8')


def write_recent_pages(directory, papers):
    directory.mkdir(parents=True, exist_ok=True)
    # Cache the first 20 pages in common views without duplicating the archive.
    ordered = sorted(papers, key=lambda row: (row.get('discovered_at') or '', row['doi']),
                     reverse=True)[:120]
    dates = Counter(row['publication_date'] for row in papers)
    dates_by_chunk = []
    for start in range(0, len(ordered), 6):
        chunk = ordered[start:start + 6]
        file_number = start // 6
        dates_by_chunk.append([row['publication_date'] for row in chunk])
        (directory / f'{file_number}.json').write_text(
            json.dumps(chunk, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    (directory / 'index.json').write_text(
        json.dumps({'days': list(dates.items()), 'chunks': dates_by_chunk},
                   separators=(',', ':')), encoding='utf-8')



def public_collection(report):
    summary = {}
    for key in ('completed_at', 'publication_start', 'publication_end'):
        value = report.get(key)
        if isinstance(value, str):
            try:
                datetime.fromisoformat(value)
            except ValueError:
                continue
            summary[key] = value
    for key in ('searches', 'candidates', 'verified', 'new'):
        if type(report.get(key)) is int:
            summary[key] = report[key]
    if isinstance(report.get('coverage_complete'), bool):
        summary['coverage_complete'] = report['coverage_complete']
    if isinstance(report.get('countries'), list):
        summary['countries'] = [code for code in report['countries'] if isinstance(code, str) and code in SEARCH_COUNTRIES]
    return summary


def package_snapshot(directory, output):
    """Package only verified CSV parts and the manifest fields needed to read them."""
    state = json.loads((directory / 'collection.json').read_text(encoding='utf-8'))
    names = snapshot_files(state)
    manifest = {'dataset_sha256': state['dataset_sha256']}
    if names:
        manifest['snapshot_files'] = names
    else:
        names = ['papers.csv' if (directory / 'papers.csv').is_file() else 'papers.csv.gz']
    output.mkdir(parents=True)
    for name in names:
        shutil.copyfile(directory / name, output / name)
    (output / 'collection.json').write_text(json.dumps(manifest), encoding='utf-8')
    read(output, normalize=False)


def staff_review_url(local_url=None):
    """Production takes a public HTTPS URL. An explicit preview uses loopback HTTP."""
    value = (os.environ.get('PFINDER_REVIEW_URL', '') if local_url is None else local_url).strip()
    if not value and local_url is None:
        return ''
    try:
        link = urlsplit(value)
        host = link.hostname or ''
        valid = (not re.search(r'[\s\x00-\x1f\x7f\\?#]', value) and link.port != 0
                 and link.username is None and link.password is None)
        if local_url is None:
            # DNS names for a Cloudflare-managed review host, including workers.dev.
            dns_name = re.fullmatch(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?', host)
            valid = valid and link.scheme == 'https' and dns_name and not host.endswith('.localhost')
        else:
            valid = valid and link.scheme == 'http' and host in ('127.0.0.1', 'localhost', '::1')
    except ValueError:
        valid = False
    if not valid:
        raise ValueError('Use a loopback HTTP URL for the local preview.' if local_url is not None else
                         'PFINDER_REVIEW_URL must be an absolute HTTPS URL on the review host, without credentials, query or fragment.')
    return value


def write_rss_snapshot(output, rows, dataset_sha256, now):
    cutoff = now - timedelta(days=7)
    keys = (
        'doi', 'title', 'journal', 'publication_date', 'discovered_at', 'fields',
        'countries', 'universities', 'authors', 'products', 'matlab_releases',
        'first_author_countries', 'corresponding_author_countries', 'quotes', 'affiliations',
    )
    recent = []
    for row in rows:
        try:
            discovered = datetime.fromisoformat(row['discovered_at'])
        except ValueError:
            continue
        if discovered.tzinfo is not None and cutoff <= discovered <= now:
            recent.append((discovered, row))
    recent.sort(key=lambda item: (item[0], item[1]['doi']), reverse=True)
    papers = [{key: row[key] for key in keys} for _, row in recent[:1000]]
    snapshot = {'papers': papers, 'metadata': {'fields': FIELDS, 'dataset_sha256': dataset_sha256}}
    output.write_text(json.dumps(snapshot, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')


def build(output=None, *, local_review_url=None):
    output = Path(output or ROOT / '_site')
    review_url = staff_review_url(local_review_url)
    rows, state = read(ROOT / 'data')
    rss_url = json.loads((ROOT / 'rss/site-config.json').read_text(encoding='utf-8')).get('rss_url', '')
    semantic_url = ''
    if os.environ.get('PFINDER_ENABLE_SEMANTIC_SEARCH') == 'true':
        semantic_url = os.environ.get('PFINDER_SEMANTIC_URL', '').strip()
    for name, url in [('RSS', rss_url), ('Natural language search', semantic_url)]:
        if not url:
            continue
        parsed = urlsplit(url)
        if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError(f'{name} service URL must be a public HTTPS base URL.')
    output.mkdir(parents=True, exist_ok=True)
    (output / 'data').mkdir(exist_ok=True)
    shutil.copytree(ROOT / 'static', output / 'static', dirs_exist_ok=True)
    environment = Environment(loader=FileSystemLoader(ROOT / 'templates'), autoescape=select_autoescape(['html']))

    def asset_url(endpoint, filename):
        version = hashlib.sha256((ROOT / 'static' / filename).read_bytes()).hexdigest()[:16]
        return 'static/' + filename + '?v=' + version

    researchers = researcher_papers(rows, os.environ.get('PFINDER_RESEARCHER_CACHE'))
    html = environment.get_template('index.html').render(
        csrf_token='', url_for=asset_url, researcher_preview=bool(researchers['papers']),
        coverage=faq_coverage(rows, ROOT / 'data'), review_url=review_url)
    (output / 'index.html').write_text(html, encoding='utf-8')
    revision = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=ROOT, capture_output=True, text=True).stdout.strip()
    # Checkpoints, verification attempts and manual controls belong to collection
    # jobs. Publish the aggregate report fields consumed by the public site.
    collection = public_collection(state.get('collection', {}))
    published = {row['doi'].lower() for row in rows}
    universities = sorted({name for row in rows for name in row['universities']})
    mapping = state.get('university_countries', {})
    public_mapping = {name: [code for code in mapping[name] if isinstance(code, str) and code in COUNTRIES]
                      for name in universities if isinstance(mapping.get(name), list)}
    dataset = {'papers': rows, 'latest_dois': [doi for doi in state.get('latest_dois', [])
                                               if isinstance(doi, str) and doi.lower() in published],
               'metadata': {'countries': [{'code': code, 'name': name} for code, name in SEARCH_COUNTRIES.items()],
                   'fields': FIELDS, 'coverage': sorted({country for row in rows for country in row['countries']}),
                   'universities': universities, 'university_countries': public_mapping,
                   'archive_publication_start': min((row['publication_date'] for row in rows), default=''),
                   'archive_publication_end': max((row['publication_date'] for row in rows), default=''),
                   'total': len(rows), 'alerts_available': bool(rss_url), 'rss_url': rss_url,
                   'semantic_url': semantic_url, 'collection': collection,
                   'source_revision': revision, 'd1_revision': search_revision(),
                   'd1_search_enabled': os.environ.get('PFINDER_ENABLE_D1_SEARCH') == 'true',
                   'dataset_sha256': state['dataset_sha256']}}
    if review_url:
        dataset['metadata']['review_url'] = review_url
    (output / 'data/papers.json').write_text(json.dumps(dataset, ensure_ascii=False), encoding='utf-8')
    write_rss_snapshot(output / 'data/rss-papers.json', rows, state['dataset_sha256'], datetime.now(timezone.utc))
    if semantic_url:
        # Semantic retrieval needs exact structured filters and DOI identity,
        # not usage excerpts, contacts, or the rest of each paper record.
        scope_keys = ('doi', 'publication_date', 'discovered_at', 'countries', 'universities',
                      'fields', 'products', 'first_author_countries', 'corresponding_author_countries',
                      'matlab_releases')
        scope = {'source_revision': revision, 'papers': [
            {key: row[key] for key in scope_keys} for row in rows
        ]}
        (output / 'data/semantic-scope.json').write_text(
            json.dumps(scope, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    by_date = sorted(rows, key=lambda row: (row['publication_date'], row['doi']), reverse=True)
    first_page = by_date[:6]
    country_papers = {}
    for row in rows:
        for code in set(row['countries']).intersection(SEARCH_COUNTRIES):
            country_papers.setdefault(code, []).append(row)
    page_root = output / 'data' / 'country-pages' / state['dataset_sha256']
    write_recent_pages(page_root / '_all' / 'recent', rows)
    write_date_pages(page_root / '_all', by_date)
    locations = {}
    for code, papers in sorted(country_papers.items()):
        ordered = sorted(papers, key=lambda row: (row['publication_date'], row['doi']), reverse=True)
        for position, paper in enumerate(ordered):
            locations.setdefault(paper['doi'], (code, position))
        write_recent_pages(page_root / code / 'recent', papers)
        write_date_pages(page_root / code, ordered, dashboard=archive_distribution(papers))
        (output / f'data/papers-{code}.json').write_text(
            json.dumps({'source_revision': revision, 'papers': papers}, ensure_ascii=False,
                       separators=(',', ':')), encoding='utf-8')
    chunks = write_network_papers(output / 'data/researcher-networks' / revision / 'papers',
                                  rows, researchers['papers'])
    researchers['chunks'] = [chunks[p[1]] for p in researchers['papers']]
    # Keep institution-specific networks local to the same buckets as paper filters.
    account_ids = {name: i for i, name in enumerate(universities)}
    networks = defaultdict(list)
    for paper in researchers['papers']:
        buckets = {account_ids[name] % UNIVERSITY_BUCKETS for _, _, affiliations in paper[3]
                   for name, _ in affiliations if name in account_ids}
        for bucket in buckets:
            networks[bucket].append(paper)
    network_countries = write_researcher_networks(output, researchers['papers'], revision, chunks)
    public_metadata = dict(dataset['metadata'], first_page=first_page,
                           matlab_releases=sorted({release for row in rows for release in row['matlab_releases']},
                                                  reverse=True),
                           researcher_networks={'revision': revision, 'countries': network_countries},
                           country_archives=sorted(country_papers), monthly_pages=True, recent_pages=True,
                           research_topic_shards=True, topic_page_size=DATE_CHUNK_SIZE,
                           text_block=TEXT_BLOCK, university_buckets=UNIVERSITY_BUCKETS,
                           network_buckets=sorted(networks))
    (output / 'data/metadata.json').write_text(json.dumps(public_metadata, ensure_ascii=False), encoding='utf-8')
    summary = json.dumps(archive_distribution(rows), ensure_ascii=False, separators=(',', ':'))
    (output / 'data/dashboard.json').write_text(summary, encoding='utf-8')
    write_affiliation_rankings(output, rows, dataset['metadata']['university_countries'])
    topics = topic_archive(rows, ROOT / 'data/research-topic-annotations.jsonl')
    topic_dir = output / 'data/research-topics' / revision
    topic_dir.mkdir(parents=True, exist_ok=True)
    write_topic_indexes(topic_dir / 'papers', rows, by_date, topics, locations, universities, chunks)
    for bucket, papers in networks.items():
        write_index(topic_dir / 'papers', f'authors-{bucket}',
                    {'papers': papers, 'chunks': [chunks[p[1]] for p in papers]})
    overview = Counter()
    scoped_overview = Counter()
    details = {}
    field_details = defaultdict(Counter)
    for paper in topics['papers']:
        month = paper['date'][:7]
        dimensions = (month, *(tuple(sorted(set(paper[key]))) for key in
                               ('countries', 'universities', 'fields', 'products')))
        overview[(month, (), (), *dimensions[3:])] += 1
        scoped_overview[dimensions] += 1
        year = month[:4]
        tags = tuple(sorted(set(paper['topics'])))
        details.setdefault(year, Counter())[(*dimensions, tags)] += 1
        # The unscoped field chart needs no university or country lists.
        for field in dimensions[3] or ('Unclassified',):
            field_details[field][(month, (), (), (field,), dimensions[4], tags)] += 1
    field_files = {field: f'field-{i}' for i, field in enumerate(sorted(field_details))}
    (topic_dir / 'overview.json').write_text(
        json.dumps({'years': sorted(details), 'fields': field_files, 'rows': [(*key, count) for key, count in overview.items()]},
                   ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    (topic_dir / 'scoped-overview.json').write_text(
        json.dumps({'rows': [(*key, count) for key, count in scoped_overview.items()]},
                   ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    details.update({field_files[field]: counts for field, counts in field_details.items()})
    for year, counts in details.items():
        keys = {topic for key in counts for topic in key[-1]}
        (topic_dir / f'{year}.json').write_text(
            json.dumps({'catalog': {key: topics['catalog'][key] for key in sorted(keys)},
                        'rows': [(*key[:-1], count, key[-1]) for key, count in counts.items()]},
                       ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    (output / 'data/research-topics.json').write_text(
        json.dumps(topics, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    (output / 'data/researchers.json').write_text(
        json.dumps(researchers, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    print(f"Researcher data covers {len(researchers['papers'])} of {researchers['eligible_papers']} verified papers.")
    public_manifest = {'dataset_sha256': state['dataset_sha256'], 'collection': collection,
                       'latest_dois': dataset['latest_dois'], 'university_countries': public_mapping}
    for key in ('snapshot_files', 'university_metadata_updated_at'):
        if key in state:
            public_manifest[key] = state[key]
    (output / 'data/collection.json').write_text(json.dumps(public_manifest, ensure_ascii=False), encoding='utf-8')
    (output / '.nojekyll').touch()
    print('Built GitHub Pages website with ' + str(len(rows)) + ' verified papers.')
    return output


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--snapshot-artifact', type=Path, help='Create a downloadable verified CSV snapshot in a new directory')
    mode.add_argument('--preview-site', type=Path, help='Build the public site into a local preview directory')
    parser.add_argument('--local-review-url', help='Loopback login URL for --preview-site')
    args = parser.parse_args()
    if bool(args.local_review_url) != bool(args.preview_site):
        parser.error('--preview-site and --local-review-url are used together')
    if args.preview_site:
        build(args.preview_site, local_review_url=args.local_review_url)
    elif args.snapshot_artifact:
        package_snapshot(ROOT / 'data', args.snapshot_artifact)
    else:
        build()
