"""Bounded public-literature search using the original BlackLight evidence parser."""
import concurrent.futures
from collections import Counter
import json
import os
import re
import tempfile
import time
from xml.etree import ElementTree as ET
from datetime import date, timedelta
from pathlib import Path
from threading import Event, Lock
from urllib.parse import urlencode, urlparse

from . import legacy_monitor as legacy
from .contacts import html_contacts, unique, xml_contacts
from .discovery import canonical_doi, discover
from .filters import COUNTRIES, SEARCH_COUNTRIES
from .institutions import university_countries, combine_countries
from .oa_pdf import pdf_body, pdf_locations
from .store import get_state, load_papers, save_papers, set_state, timestamp, utcnow

DEFAULT_COUNTRIES = ','.join(SEARCH_COUNTRIES)
BACKFILL_PRIORITY = ('KR', 'JP', 'US')
PUBLISHERS = ('pmc.ncbi.nlm.nih.gov', 'www.ncbi.nlm.nih.gov', 'www.nature.com',
              'www.frontiersin.org', 'link.springer.com', 'www.mdpi.com',
              'onlinelibrary.wiley.com', 'journals.plos.org', 'www.sciencedirect.com',
              'ieeexplore.ieee.org', 'journals.sagepub.com', 'www.tandfonline.com',
              'academic.oup.com', 'doi.org', 'arxiv.org')


def educational_countries(paper, author=None):
    authors = [author] if author else paper.get('authorships', [])
    return sorted({institution['country_code'] for author in authors for institution in author.get('institutions', [])
                   if institution.get('type') == 'education' and institution.get('country_code') in COUNTRIES})


PRODUCT = re.compile(r'\b(MATLAB|Simulink)\b', re.I)
# Evaluate local clauses, not a whole paragraph: "Previous work used MATLAB;
# we use Python" must not become evidence just because both words are present.
CLAUSE_BREAK = re.compile(r'(?<!(?i:et al\.))(?<=[.!?])\s+|[;]\s*|,?\s+(?=(?i:whereas|while|but|however|rather than|instead of)\b)|(?:,\s*|\s+and\s+)(?=(?i:not)\b)')
ACTION = re.compile(r'\b(?:us(?:e[ds]?|ing)|implement\w*|perform\w*|develop\w*|process\w*|comput\w*|calculat\w*|simulat\w*|analy[sz]\w*|model(?:ed|led|ing|ling)|execut\w*|conduct\w*|generat\w*|design\w*|writ(?:ten|ing|e)|interfac\w*|acquir\w*|collect\w*)\b', re.I)
VERSION = re.compile(r'\bR20\d{2}[ab]\b', re.I)
ATTRIBUTED = re.compile(r'\b(?:(?:previous|prior|earlier|other|related|existing|published)\s+(?:research|stud(?:y|ies)|work|methods?|authors?|approaches?)|et\s+al\.?|[\w]+[’\u0027]s\s+(?:research|stud(?:y|ies)|work|method|approach))\b', re.I)
# Author-year citations parenthesized in a description of this study are not
# themselves attribution of the activity to a different study.
CITATION = re.compile(r'\([^()]{0,100}\bet\s+al\.?[^()]{0,50}\b(?:19|20)\d{2}[^()]{0,20}\)', re.I)
NEGATIVE_BEFORE = re.compile(r'\b(?:without|rather than|instead of|no\s+(?:use\s+of\s+)?|not(?!\s+(?:solely|only|just)\b)|never|didn.t|wasn.t|weren.t|isn.t)\b(?:\W+\w+){0,5}\W*$', re.I)
NEGATIVE_AFTER = re.compile(r'^\W*(?:software\W+|tool(?:box)?\W+|environment\W+)?(?:was|were|is|are|has\s+been|have\s+been)?\W*(?:not(?!\s+(?:only|just)\b)|never)\s+(?:used?|implemented|performed|employed|involved|selected|required)', re.I)
# Follow only a coordinated list of product names, not other clauses or verbs.
COORDINATED_PRODUCTS = re.compile(r'^(?:\s*(?:/|&|,|and\b|or\b|nor\b)\s*(?:MATLAB|Simulink)\b)+', re.I)
NEITHER_PRODUCT = re.compile(r'\bneither\s+(?:(?:MATLAB|Simulink)\s+nor\s+)?$', re.I)
GENERIC = re.compile(r'\b(?:widely\s+used|commonly\s+used|popular\s+software|(?:in use|available)\s+include|other\s+\w+s?\s+include|compatib\w*\s+with|interoperab\w*\s+with)\b', re.I)
ILLUSTRATIVE = re.compile(r'\bsuch as\b', re.I)
ACTUAL_PASSIVE = re.compile(r'\b(?:was|were|has been|have been)\s+(?:\w+\s+){0,2}(?:used|implemented|performed|developed|processed|computed|calculated|simulated|analy[sz]ed|conducted|acquired|collected)\b', re.I)
CURRENT = re.compile(r'\b(?:we|our|this (?:study|work|paper|research|experiment)|the (?:model|data|results|analysis|simulations?|experiments?|experimenta\w* setup|proposed \w+))\b', re.I)
HYPOTHETICAL = re.compile(r'\b(?:can|could|may|might|would)\s+(?:also\s+|fully\s+)?(?:be\s+)?(?:used?|implemented|performed|developed|processed|computed|calculated|simulated|analy[sz]ed|programmed|exported|aggregated|use|simulate)\b', re.I)


def evidence_matches(blocks):
    """Conservative, clause-local evidence; this is not an independent usage audit."""
    evidence = []
    for block in blocks:
        if re.search(r'^\s*\d+[.)]?\s*.*\b(?:doi|ISBN)\b', block, re.I):
            continue
        for clause in CLAUSE_BREAK.split(block):
            clause = clause.strip()
            if not PRODUCT.search(clause):
                continue
            # Preserve actual-use statements with unrelated negations and ordinary citations.
            # Generic lists, interoperability or hypothetical actions remain unverified
            # unless this clause explicitly identifies a current study activity.
            context = CITATION.sub('', clause)
            current = bool(CURRENT.search(context))
            if HYPOTHETICAL.search(context) or (GENERIC.search(context) and not current):
                continue
            if ILLUSTRATIVE.search(context) and not (current or ACTUAL_PASSIVE.search(context)):
                continue
            if re.search(r'\b(?:compatib\w*|interoperab\w*)\s+with\b', context, re.I):
                continue
            # Retain the whole short clause, but for unusually long clauses
            # require the usage cue within the excerpt surrounding a product.
            for product in PRODUCT.finditer(clause):
                attribution = ATTRIBUTED.search(context)
                if attribution and not (re.search(r'\b(?:we|our)\b', clause[:product.start()], re.I)
                                        and ACTION.search(clause[:product.start()])
                                        and attribution.start() > product.end()
                                        and len(list(PRODUCT.finditer(clause))) == 1):
                    continue
                excerpt = clause[max(0, product.start()-220):min(len(clause), product.end()+450)]
                before, after = clause[:product.start()], clause[product.end():]
                coordinated = COORDINATED_PRODUCTS.match(after)
                if (NEGATIVE_BEFORE.search(before) or NEITHER_PRODUCT.search(before)
                        or NEGATIVE_AFTER.search(after)
                        or (coordinated and NEGATIVE_AFTER.search(after[coordinated.end():]))):
                    continue
                near = clause[max(0, product.start()-150):min(len(clause), product.end()+100)]
                if not (ACTION.search(near) or VERSION.search(near)):
                    continue
                match = (product.group(0).lower(), excerpt)
                if match not in evidence:
                    evidence.append(match)
    return evidence


def evidence_blocks(blocks):
    return list(dict.fromkeys(excerpt for _, excerpt in evidence_matches(blocks)))


def log_stage(stage, **details):
    print(json.dumps(dict(stage=stage, **details)), flush=True)


def pmc_body(meta):
    pmcid = meta.get('pmcid', '')
    if meta.get('isOpenAccess') != 'Y' or not re.fullmatch(r'PMC\d+', pmcid):
        return [], ''
    url = f'https://www.ebi.ac.uk/europepmc/webservices/rest/{pmcid}/fullTextXML'
    try:
        body = ET.fromstring(legacy.request(url).get('body', '')).find('body')
    except ET.ParseError:
        return [], ''
    if body is None:
        return [], ''
    return [' '.join(''.join(p.itertext()).split()) for p in body.iter('p')], url


def verify(paper, meta):
    quotes, evidence_urls, checked, errors = [], [], [], []
    blocked_hosts = set()
    accepted_products = set()
    paper.pop('_verification_reason', None)

    def inspect(blocks):
        matches = evidence_matches(blocks)
        accepted_products.update(product for product, _ in matches)
        return list(dict.fromkeys(excerpt for _, excerpt in matches))
    corresponding_names = [a.get('author', {}).get('display_name', '') for a in paper.get('authorships', []) if a.get('is_corresponding')]
    contacts = []
    urls = legacy.fulltext_urls(paper, meta)
    arxiv_id = re.fullmatch(r'https://doi\.org/10\.48550/arxiv\.(\d{4}\.\d{4,5})', paper['doi'], re.I)
    if arxiv_id:
        urls.insert(0, 'https://arxiv.org/html/' + arxiv_id[1])
    for url in urls:
        parsed = urlparse(url)
        if parsed.scheme != 'https' or parsed.hostname not in PUBLISHERS:
            continue
        result = legacy.request(url)
        raw = result.get('body', '')
        contacts.extend(html_contacts(raw, corresponding_names, result.get('url', url)))
        if result.get('error') or re.search(r'Checking your browser|Just a moment|Access Denied|sgcaptcha|Enable JavaScript and cookies', raw[:6000], re.I):
            errors.append('Full text unavailable or blocked')
            blocked_hosts.update((parsed.hostname, urlparse(result.get('url', url)).hostname))
            continue
        parser = legacy.Paragraphs()
        parser.feed(raw)
        if sum(map(len, parser.blocks)) < 2500:
            continue
        checked.append(result['url'])
        found = inspect(parser.blocks)
        if found:
            quotes.extend(found)
            evidence_urls.append(result['url'])
            break
    # HTML may be a landing page. Only a complete OA article body can support
    # a negative result, and an unmatched product mention still needs review.
    if not quotes:
        blocks, source_url = pmc_body(meta)
        if sum(map(len, blocks)) >= 2500:
            checked.append(source_url)
            quotes = inspect(blocks)
            if quotes:
                evidence_urls.append(source_url)
            elif not any(re.search(r'\b(?:MATLAB|Simulink)\b', b, re.I) for b in blocks):
                paper['_complete_negative'] = True
                paper['_verification_reason'] = 'no_product_in_complete_pmc_body'
                log_stage('verification', doi=paper['doi'], status='no_product_in_pmc_body')
                return None
    if not quotes:
        # Explicit OA metadata only; never retry a provider that denied access,
        # and never infer a negative result from incomplete PDF extraction.
        for index, url in enumerate(pdf_locations(paper, PUBLISHERS, blocked_hosts)):
            if index >= 2:
                break
            try:
                blocks, source_url = pdf_body(url, PUBLISHERS, blocked_hosts)
            except Exception:
                errors.append('Open PDF unavailable or unreadable')
                continue
            if sum(map(len, blocks)) < 2500:
                continue
            checked.append(source_url)
            quotes = inspect(blocks)
            if quotes:
                evidence_urls.append(source_url)
                break
    paper['_verification_reason'] = ('confirmed' if quotes else 'insufficient_evidence' if checked
                                     else 'blocked_or_unavailable' if errors else 'no_readable_full_text')
    log_stage('verification', doi=paper['doi'], status='confirmed' if quotes else 'unverified',
              reason=paper['_verification_reason'], parsed=len(checked), blocked_or_failed=len(errors))
    if not quotes:
        return None
    authors = paper.get('authorships', [])
    universities = sorted({i['display_name'] for a in authors for i in a.get('institutions', []) if i.get('type') == 'education'})
    first = sorted({c for a in authors if a.get('author_position') == 'first' for c in educational_countries(paper, a)})
    corresponding = sorted({c for a in authors if a.get('is_corresponding') for c in educational_countries(paper, a)})
    source = (paper.get('primary_location') or {}).get('source') or {}
    row = dict(doi=paper['doi'], title=paper.get('title', ''), publication_date=paper.get('publication_date', ''),
                journal=source.get('display_name', ''), fields=legacy.classify(paper),
                countries=educational_countries(paper), universities=universities,
                authors=[a.get('author', {}).get('display_name', '') for a in authors],
                first_author_countries=first, corresponding_author_countries=corresponding,
                corresponding_names=corresponding_names, corresponding_authors=unique(contacts),
                affiliations=' | '.join(sorted({s for a in authors for s in a.get('raw_affiliation_strings', [])})),
                quotes=' | '.join(quotes), products=[p for p in ['MATLAB', 'Simulink'] if p.lower() in accepted_products],
                evidence_urls=evidence_urls, source_url=paper.get('id', '').replace('https://openalex.org/', 'https://api.openalex.org/works/'),
                checked_date=utcnow().date().isoformat(), source='OpenAlex metadata + accessible public full text')
    return add_xml_contacts(row, meta)


def add_xml_contacts(row, meta):
    pmcid = meta.get('pmcid', '')
    if re.fullmatch(r'PMC\d+', pmcid):
        url = 'https://www.ebi.ac.uk/europepmc/webservices/rest/' + pmcid + '/fullTextXML'
        response = legacy.request(url)
        row['corresponding_authors'] = unique(row.get('corresponding_authors', []) + xml_contacts(response.get('body', ''), url))
    row['contact_checked_date'] = utcnow().date().isoformat()
    return row


def refresh_contacts(engine, rows, now):
    cutoff = (now - timedelta(days=30)).date().isoformat()
    pending = [row for row in rows if row.get('contact_checked_date', '') < cutoff][:10]
    if not pending:
        return 0
    metadata, errors = legacy.epmc_lookup(pending)
    for row in pending:
        for url in row.get('evidence_urls', [])[:2]:
            if urlparse(url).hostname not in PUBLISHERS:
                continue
            response = legacy.request(url)
            found = html_contacts(response.get('body', ''), row.get('corresponding_names', []), response.get('url', url))
            row['corresponding_authors'] = unique(row.get('corresponding_authors', []) + found)
        suffix = row['doi'].split('doi.org/')[-1].lower()
        add_xml_contacts(row, metadata.get(suffix, {}))
    save_papers(engine, pending, now)
    return len(pending)


def publication_windows(start, end, cursor=0, count=3):
    """Always check recent papers, plus rotating monthly slices of older dates."""
    start, end = date.fromisoformat(start), date.fromisoformat(end)
    recent_start = max(start, end - timedelta(days=30))
    months = []
    month = start.replace(day=1)
    while month < recent_start:
        next_month = date(month.year + (month.month == 12), month.month % 12 + 1, 1)
        low, high = max(start, month), min(recent_start - timedelta(days=1), next_month - timedelta(days=1))
        if low <= high:
            months.append((low.isoformat(), high.isoformat()))
        month = next_month
    recent = (recent_start.isoformat(), end.isoformat())
    if not months:
        return [recent], 0
    chosen = [months[(cursor + index) % len(months)] for index in range(min(count, len(months)))]
    return [recent, *chosen], (cursor + len(chosen)) % len(months)


def balanced_candidates(candidates, attempts, limit):
    """Give dates, application areas and affiliation countries a chance each run."""
    groups = {}
    for paper in candidates:
        fields = legacy.classify(paper)
        area = 'Aerospace & Defense' if 'Aerospace & Defense' in fields else (fields[0] if fields else 'Other')
        country = educational_countries(paper)[0]
        groups.setdefault((paper.get('publication_date', '')[:7], area, country), []).append(paper)
    for group in groups.values():
        group.sort(key=lambda paper: (attempts.get(paper['doi'].lower(), ''), paper.get('publication_date', ''), paper['doi']))
    # Interleave areas inside each month/country, then interleave those buckets.
    # A broad run must not spend its entire limit on the earliest month.
    buckets = {}
    for month, area, country in sorted(groups):
        buckets.setdefault((month, country), []).append(groups[(month, area, country)])
    queues = []
    for area_groups in buckets.values():
        queues.append([group[index] for index in range(max(map(len, area_groups)))
                       for group in area_groups if index < len(group)])
    selected = []
    index = 0
    while len(selected) < limit:
        added = False
        for queue in queues:
            if index < len(queue):
                selected.append(queue[index])
                added = True
                if len(selected) == limit:
                    break
        if not added:
            break
        index += 1
    return selected


def publication_start(now):
    configured = os.environ.get('COLLECT_PUBLICATION_START')
    if configured:
        start = date.fromisoformat(configured)
    elif 'COLLECT_LOOKBACK_DAYS' in os.environ:
        days = int(os.environ['COLLECT_LOOKBACK_DAYS'])
        if not 1 <= days <= 3650:
            raise ValueError('COLLECT_LOOKBACK_DAYS must be 1–3650.')
        start = (now - timedelta(days=days)).date()
    else:
        start = date(2021, 1, 1)
    if start > now.date():
        raise ValueError('Collection start must not be after today.')
    return start.isoformat()


def collect(engine, now=None, countries_override=None):
    now = now or utcnow()
    countries = set(countries_override or os.environ.get('COLLECT_COUNTRIES', DEFAULT_COUNTRIES).split(','))
    countries = sorted(c.strip().upper() for c in countries if c.strip())
    if any(c not in COUNTRIES for c in countries):
        raise ValueError('COLLECT_COUNTRIES must use ISO 3166-1 alpha-2 country codes.')
    countries = [country for country in countries if country in SEARCH_COUNTRIES]
    start = publication_start(now)
    end = os.environ.get('COLLECT_PUBLICATION_END', now.date().isoformat())
    if not date.fromisoformat(start) <= date.fromisoformat(end) <= now.date():
        raise ValueError('Collection end must be between its start and today.')
    max_pages = int(os.environ.get('COLLECT_MAX_PAGES', '2'))
    verify_limit = int(os.environ.get('COLLECT_VERIFY_LIMIT', '150'))
    if not 1 <= max_pages <= 10 or not 1 <= verify_limit <= 1000:
        raise ValueError('Collection bounds are invalid.')
    cache = Path(os.environ.get('COLLECT_CACHE_DIR', str(Path(tempfile.gettempdir()) / 'blacklight-cache')))
    cache.mkdir(parents=True, exist_ok=True)
    legacy.CACHE = cache
    archived = load_papers(engine)
    known = {canonical_doi(r['doi']) for r in archived}
    print('Collecting papers for ' + ', '.join(countries) + '; existing verified papers: ' + str(len(archived)), flush=True)
    candidates, errors, searches, search_errors = {}, [], [], []
    window_count = int(os.environ.get('COLLECT_BACKFILL_MONTHS', '3'))
    if not 1 <= window_count <= 120:
        raise ValueError('COLLECT_BACKFILL_MONTHS must be 1-120.')
    previous_start = get_state(engine, 'backfill_publication_start',
                               get_state(engine, 'collection', {}).get('publication_start'))
    cursor = int(get_state(engine, 'backfill_cursor', 0)) if previous_start == start else 0
    windows, next_cursor = publication_windows(start, end, cursor, window_count)
    queue_only = os.environ.get('COLLECT_QUEUE_ONLY') == 'true'
    daily = queue_only or os.environ.get('COLLECT_DAILY_BACKFILL') == 'true'
    order = [c for c in (*BACKFILL_PRIORITY, *countries) if c in countries]
    order = list(dict.fromkeys(order))
    if daily and not order:
        raise ValueError('No supported countries for daily collection.')
    daily_progress = get_state(engine, 'daily_backfill', {})
    if daily_progress.get('start') != start:
        daily_progress = {}
    offsets = dict(daily_progress.get('offsets', {}))
    historical_country = None
    if daily:
        country_index = (order.index(daily_progress['last_country']) + 1) % len(order) if daily_progress.get('last_country') in order else 0
        historical_country = order[country_index]
        # Korea's first 2021 batches were collected separately.
        initial_offset = 12 if historical_country == 'KR' and start == '2021-01-01' and end >= '2022-02-01' else 0
        windows, next_cursor = publication_windows(start, end, offsets.get(historical_country, initial_offset), 1)

    delayed = None
    if daily:
        # Revisit the preceding 31 days for one rotating country without
        # moving its long-term historical cursor.
        high = date.fromisoformat(windows[0][0]) - timedelta(days=1)
        low = max(date.fromisoformat(start), high - timedelta(days=30))
        if low <= high and (low.isoformat(), high.isoformat()) not in windows:
            delayed = (low.isoformat(), high.isoformat())

    rate_limited = Event()
    # Up to six GitHub matrix jobs share one OpenAlex budget. Spread
    # requests over time, leaving headroom under the 30/s free-key limit.
    runners = 6 if os.environ.get('BACKFILL_LABEL') else 1
    interval = runners / (24 if os.environ.get('OPENALEX_API_KEY') else 9)
    pacing = Lock()
    next_request = 0.0

    def search_part(job):
        nonlocal next_request
        window_start, window_end, country, term = job[:4]
        first_page = job[4] if len(job) > 4 else 1
        followups = []
        candidates, searches, search_errors = {}, [], []
        for page in range(first_page, first_page + max_pages):
            with pacing:
                if not rate_limited.is_set():
                    rate_limited.wait(max(0, next_request - time.monotonic()))
                    next_request = time.monotonic() + interval
            if rate_limited.is_set():
                search_errors.append(f'{window_start}/{country}/{term}: skipped after HTTP 429')
                break
            params = {'filter': f'authorships.countries:{country.lower()},from_publication_date:{window_start},to_publication_date:{window_end},type:article|conference-paper',
                      'select': 'id,doi,title,type,publication_date,authorships,primary_location,locations,abstract_inverted_index',
                      'search': term, 'sort': 'publication_date:desc', 'per-page': 100, 'page': page}
            if os.environ.get('OPENALEX_API_KEY'):
                params['api_key'] = os.environ['OPENALEX_API_KEY']
            print(f'Searching {window_start} to {window_end} / {country} / {term} / page {page}', flush=True)
            result = legacy.request('https://api.openalex.org/works?' + urlencode(params), cache=False)
            if result.get('error'):
                reason = 'HTTP 429 (OpenAlex rate or daily budget limit)' if str(result['error']).startswith('HTTP Error 429:') else 'request failed'
                if reason.startswith('HTTP 429'):
                    rate_limited.set()
                log_stage('openalex', country=country, product=term, page=page, error=reason)
                search_errors.append(f'{window_start}/{country}/{term}: {reason}')
                break
            try:
                payload = json.loads(result['body'])
                if 'results' not in payload:
                    raise ValueError('Missing results')
            except (ValueError, TypeError):
                search_errors.append(f'{window_start}/{country}/{term}: invalid API response')
                break
            results = payload['results']
            searches.append({'country': country, 'product': term, 'page': page, 'returned': len(results), 'total': payload.get('meta', {}).get('count', 0), 'publication_start': window_start, 'publication_end': window_end})
            for p in results:
                key = canonical_doi(p.get('doi'))
                if (key and key not in known and p.get('type') in ('article', 'conference-paper')
                        and window_start <= (p.get('publication_date') or '') <= window_end
                        and educational_countries(p)):
                    p['doi'] = key
                    candidates[key] = p
            log_stage('openalex', **searches[-1], candidates=len(candidates),
                      capped=page == max_pages and searches[-1]['total'] > page * params['per-page'])
            total = searches[-1]['total']
            if page == 1 and total > min(500, max_pages * 100) and window_start < window_end:
                low, high = date.fromisoformat(window_start), date.fromisoformat(window_end)
                stride = 7 if (high - low).days >= 7 else 1
                while low <= high:
                    last = min(high, low + timedelta(days=stride - 1))
                    followups.append((low.isoformat(), last.isoformat(), country, term, 1))
                    low = last + timedelta(days=1)
                break
            if len(results) < params['per-page'] or (total and page * 100 >= total):
                break
        else:
            followups.append((window_start, window_end, country, term, page + 1))
        if search_errors:
            followups.append((window_start, window_end, country, term, page))
        return candidates, searches, search_errors, followups

    query_countries = ['|'.join(countries)] if os.environ.get('COLLECT_GROUP_COUNTRIES') == '1' else countries
    products = ('MATLAB', 'Simulink')
    job_groups = [[(low, high, country, term) for low, high in windows
                   for country in query_countries for term in products]]
    historical_candidates = {}
    historical_failed = False
    if daily:
        historical_jobs = [(low, high, historical_country, term) for low, high in windows[1:] for term in products]
        recent_jobs = [(*windows[0], country, term) for country in order for term in products]
        if delayed:
            recent_jobs.extend((*delayed, historical_country, term) for term in products)
        job_groups = [historical_jobs] + [recent_jobs[i:i+8] for i in range(0, len(recent_jobs), 8)]
    pending = [tuple(job) for job in get_state(engine, 'pending_searches', [])] if daily else []
    pending = [job for job in pending if start <= job[0] <= job[1] <= end
               and set(job[2].split('|')).issubset(countries)]
    if daily:
        job_groups.insert(1, pending[:128])
        pending = pending[128:]
    if queue_only:
        pending = get_state(engine, 'pending_searches', [])
        job_groups = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        for group_index, jobs in enumerate(job_groups):
            while jobs:
                next_jobs = []
                for found, completed, failed, followups in pool.map(search_part, jobs):
                    candidates.update(found)
                    searches.extend(completed)
                    search_errors.extend(failed)
                    if daily:
                        pending.extend(followups)
                    elif not failed:
                        next_jobs.extend(followups)
                    if daily and group_index == 0:
                        historical_candidates.update(found)
                        historical_failed |= bool(failed)
                jobs = next_jobs
    openalex_failures = len(search_errors)
    index_searches = {}
    pmc_pages = [(low, high, tuple(scope), cursor_mark)
                 for low, high, scope, cursor_mark in get_state(engine, 'pending_pmc_pages', [])
                 if start <= low <= high <= end and set(scope).issubset(countries)] if daily else []
    if queue_only:
        pmc_pages = [(low, high, tuple(scope), cursor) for low, high, scope, cursor in
                     get_state(engine, 'pending_pmc_pages', [])]
    if not queue_only and (daily or os.environ.get('BACKFILL_LABEL')) and not rate_limited.is_set():
        unavailable = set()
        jobs = [(low, high, [historical_country] if daily else countries) for low, high in windows[1:]]
        jobs.append((*windows[0], countries))
        page_jobs = [(low, high, scope, None) for low, high, scope in jobs]
        if daily:
            page_jobs.extend(pmc_pages[:8])
            pmc_pages = pmc_pages[8:]
        for index, (low, high, scope, cursor_mark) in enumerate(page_jobs):
            seed = next((row['doi'].removeprefix('https://doi.org/') for row in archived
                         if low <= row['publication_date'] <= high and set(scope).intersection(row['countries'])), None)
            found, counts, warnings = discover(low, high, scope, known, unavailable, seed,
                                               pending=pmc_pages if daily else None, cursor=cursor_mark)
            log_stage('supplementary', start=low, end=high, sources=counts, resolved=len(found), warnings=len(warnings))
            search_errors.extend(warnings)
            for source, count in counts.items():
                index_searches[source] = index_searches.get(source, 0) + count
            for doi, paper in found.items():
                if (not set(scope).intersection(educational_countries(paper))
                        or not low <= (paper.get('publication_date') or '') <= high
                        or (paper.get('type') not in ('article', 'conference-paper') and not
                            (paper.get('type') == 'preprint' and doi.startswith('https://doi.org/10.48550/arxiv.')))):
                    continue
                candidates[doi] = paper
                if index < len(jobs) - 1:
                    historical_candidates[doi] = paper
    # Rotate unresolved candidates rather than checking the same newest papers every day.
    attempts = get_state(engine, 'verification_attempts', {})
    if daily:
        for doi, paper in get_state(engine, 'pending_verification', {}).items():
            if (doi not in known and start <= paper.get('publication_date', '') <= end
                    and set(countries).intersection(educational_countries(paper))):
                candidates.setdefault(doi, paper)
    selected = balanced_candidates(candidates.values(), attempts, verify_limit)
    if daily and historical_candidates:
        historical_limit = verify_limit // 2
        preferred = balanced_candidates(historical_candidates.values(), attempts, historical_limit)
        preferred_dois = {paper['doi'].lower() for paper in preferred}
        remaining = [paper for key, paper in candidates.items() if key not in preferred_dois]
        selected = preferred + balanced_candidates(remaining, attempts, verify_limit - len(preferred))
    if queue_only:
        selected = sorted(candidates.values(), key=lambda p: (attempts.get(p['doi'], ''), p['doi']))[:verify_limit]
    if daily and attempts and not queue_only:
        # Reserve some slots for the oldest unresolved full texts even on
        # days when newly discovered DOIs fill the verification budget.
        retry = sorted((p for key, p in candidates.items() if key in attempts),
                       key=lambda p: attempts[p['doi']])[:max(1, verify_limit // 10)]
        retry_dois = {p['doi'] for p in retry}
        selected = (retry + [p for p in selected if p['doi'] not in retry_dois])[:verify_limit]
    log_stage('selection', candidates=len(candidates), selected=len(selected), indexes=index_searches)
    print('Checking full-text evidence for ' + str(len(selected)) + ' candidates.', flush=True)
    metadata, epmc_errors = legacy.epmc_lookup(selected)
    log_stage('metadata', requested=len(selected), europe_pmc_matches=len(metadata), errors=len(epmc_errors))
    if epmc_errors:
        errors.append('Europe PMC metadata lookup partially failed')
    confirmed = []
    verification_outcomes = Counter()
    verification_failures = 0
    workers = int(os.environ.get('COLLECT_VERIFY_WORKERS', '4'))
    if not 1 <= workers <= 16:
        raise ValueError('COLLECT_VERIFY_WORKERS must be 1-16.')
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(verify, p, metadata.get(p['doi'].split('doi.org/')[-1].lower(), {})): p for p in selected}
        for completed, future in enumerate(concurrent.futures.as_completed(futures), 1):
            p = futures[future]
            attempts[p['doi'].lower()] = timestamp(now)
            try:
                row = future.result()
                if row:
                    confirmed.append(row)
                    p['_verification_reason'] = 'confirmed'
                elif not p.get('_verification_reason'):
                    p['_verification_reason'] = 'unverified'
            except Exception as exc:
                p['_verification_reason'] = 'error'
                verification_failures += 1
                log_stage('verification', doi=p['doi'], status='error', error=type(exc).__name__)
            verification_outcomes[p['_verification_reason']] += 1
            if completed % 25 == 0:
                print(f'Verified {completed}/{len(selected)} candidates; confirmed: {len(confirmed)}', flush=True)
    if verification_failures:
        # Never publish a failed candidate. Preserve independent, verified
        # rows, but fail closed if the verifier produced no usable rows.
        target = search_errors if confirmed else errors
        target.append(f'Full-text verification failed for {verification_failures} candidates')
    added = save_papers(engine, confirmed, now)
    log_stage('snapshot', confirmed=len(confirmed), added=added)
    contacts_refreshed = refresh_contacts(engine, archived, now) if not queue_only and os.environ.get('COLLECT_REFRESH_CONTACTS', '1') == '1' else 0
    report = dict(completed_at=timestamp(now), countries=countries, searches=len(searches),
                  candidates=len(candidates), verified=len(selected), new=added, errors=errors,
                  verification_outcomes=dict(sorted(verification_outcomes.items())),
                  verification_failures=verification_failures, openalex_search_failures=openalex_failures,
                  openalex_rate_limited=rate_limited.is_set(),
                  publication_start=start, publication_end=end,
                  max_pages=max_pages, verification_limit=verify_limit, searched_windows=windows,
                  backfill_next_cursor=next_cursor, coverage_complete=False,
                  warnings=search_errors)
    if delayed:
        report['delayed_window'] = delayed
    report['successful_windows'] = sorted({(search['publication_start'], search['publication_end']) for search in searches})
    report['contacts_refreshed'] = contacts_refreshed
    if daily:
        report['historical_country'] = historical_country
        report['historical_search_failed'] = historical_failed
        report['supplementary_searches'] = index_searches
        report['supplementary_new'] = {
            source: sum(source in candidates[row['doi'].lower()].get('discovery_sources', []) for row in confirmed)
            for source in index_searches
        }
    if daily:
        verified_dois = {row['doi'] for row in confirmed}
        outstanding = {doi: paper for doi, paper in candidates.items() if doi not in verified_dois
                       and not paper.pop('_complete_negative', False)}
        set_state(engine, 'pending_verification', outstanding)
        set_state(engine, 'pending_searches', list(dict.fromkeys(map(tuple, pending))))
        set_state(engine, 'pending_pmc_pages', list(dict.fromkeys(pmc_pages)))
        report['pending_pmc_pages'] = len(set(pmc_pages))
        report['pending_searches'] = len(set(map(tuple, pending)))
        report['awaiting_first_verification'] = sum(doi not in attempts for doi in outstanding)
        report['awaiting_reverification'] = len(outstanding) - report['awaiting_first_verification']
        report['pending_verification_reasons'] = dict(Counter(
            paper.get('_verification_reason', 'unknown') for paper in outstanding.values()))
    if queue_only or searches or (daily and (confirmed or outstanding or pending)):
        if daily and not queue_only and len(windows) > 1:
            if not historical_failed:
                offsets[historical_country] = next_cursor
            set_state(engine, 'daily_backfill', dict(start=start, last_country=historical_country, offsets=offsets))
        set_state(engine, 'university_countries', combine_countries(
            get_state(engine, 'university_countries', {}), university_countries(candidates.values())))
        if not daily:
            set_state(engine, 'backfill_publication_start', start)
            set_state(engine, 'backfill_cursor', next_cursor)
        set_state(engine, 'latest_dois', [r['doi'].lower() for r in confirmed])
        set_state(engine, 'verification_attempts', attempts)
        set_state(engine, 'collection', report)
    else:
        raise RuntimeError('All OpenAlex searches failed: ' + '; '.join(search_errors[:2]))
    return report
