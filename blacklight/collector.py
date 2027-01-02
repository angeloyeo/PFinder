"""Bounded public-literature search using the original BlackLight evidence parser."""
import concurrent.futures
import json
import os
import re
import tempfile
import time
from collections import Counter
from xml.etree import ElementTree as ET
from datetime import date, timedelta
from pathlib import Path
from threading import Event, Lock
from urllib.parse import urlencode, urlparse

from . import legacy_monitor as legacy
from .backfill_retry import RETRY_INTERVAL, due_time
from .code_ocean import CAPSULE_DOI, evidence as capsule_evidence
from .contacts import html_contacts, unique, xml_contacts
from .discovery import canonical_doi, discover, lookup_dois
from .filters import COUNTRIES, SEARCH_COUNTRIES
from .institutions import university_countries, combine_countries
from .products import software_mentions, software_products
from .review_controls import control
from .pdf_evidence import candidate_urls as pdf_urls, read_evidence as read_pdf_evidence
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


def eligible_document(doi, work_type):
    return (work_type in ('article', 'conference-paper')
            or (work_type == 'software' and bool(CAPSULE_DOI.fullmatch(doi)))
            or (work_type == 'preprint' and doi.startswith('https://doi.org/10.48550/arxiv.')))


def evidence_blocks(blocks):
    evidence = []
    for block in blocks:
        if len(block) < 75 or re.search(r'^\s*\d+[.)]?\s*.*\b(?:doi|ISBN)\b', block, re.I):
            continue
        product = next(software_mentions(block), None)
        if product and re.search(r'used|using|implemented|performed|developed|processed|computed|calculat|simulat|analy[sz]|MathWorks|R20\d\d|toolbox|software', block, re.I):
            evidence.append(block[max(0, product.start()-220):min(len(block), product.end()+450)])
    return evidence


ABSTRACT_PRODUCT = r'\b(?:MATLAB|Simulink)\b[®™]?'
ABSTRACT_CODE = ABSTRACT_PRODUCT + r'(?:\s*/\s*' + ABSTRACT_PRODUCT + r')?\s+(?:open.source\s+)?(?:source code|code|scripts?|models?)\b'
ABSTRACT_CODE_PROVIDED = re.compile(
    r'\bwe\s+(?:also\s+)?(?:provide|release|share)\b[^.!?]{0,40}' + ABSTRACT_CODE
    + '|' + ABSTRACT_CODE + r'\s+(?:(?:is|are|was|were)\s+)?(?:provided|released|shared|available)\b'
    + r'|\b(?:this|the)\s+(?:paper|article|study)\s+is\s+accompanied by\s+(?:supplementary\s+)?' + ABSTRACT_CODE,
    re.I,
)
ABSTRACT_USE = re.compile(
    r'\bwe\s+(?:use[ds]?|employ(?:ed)?|utili[sz](?:e|ed))\s+' + ABSTRACT_PRODUCT
    + r'|\b(?:implement(?:ed)?|simulated|coded|performed|computed|carried out|analy[sz]ed|calculated|'
    r'verified|validated|evaluated)\s+(?:in|with|using)\s+(?:the\s+)?' + ABSTRACT_PRODUCT
    + r'|\b(?:we implement our method in|operated by|demonstrated by|were made on|utili[sz]ing|'
    r'fueron realizadas con|se utilizó la herramienta)\s+(?:the\s+)?' + ABSTRACT_PRODUCT
    + '|' + ABSTRACT_PRODUCT + r'\s+(?:software\s+)?(?:was|were)\s+(?:used|employed|utilized)\b',
    re.I,
)
ABSTRACT_CAUTION = re.compile(
    r'\b(?:can|could|may|might|would|should|will|not|never|without|instead of|'
    r'future work|previous (?:work|studies)|third.party)\b', re.I,
)


def abstract_evidence(paper):
    """Find statements of study use or accompanying software in the abstract."""
    use, code = [], []
    for sentence in re.split(r'(?<=[.!?])\s+(?=[A-Z])', legacy.abstract(paper)):
        if ABSTRACT_CAUTION.search(sentence) or not software_products(sentence):
            continue
        if ABSTRACT_USE.search(sentence):
            use.append(sentence)
        elif ABSTRACT_CODE_PROVIDED.search(sentence):
            code.append(sentence)
    return (use, 'Abstract evidence · reported software use') if use else (
        code, 'Abstract evidence · accompanying code or model')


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
    paper.pop('_complete_negative', None)
    paper.pop('_pending_reason', None)
    paper.pop('_pending_sources', None)
    quotes, evidence_urls, checked, errors = [], [], [], []
    if paper.get('type') == 'software' and CAPSULE_DOI.fullmatch(paper['doi']):
        findings = capsule_evidence(legacy.request, doi=paper['doi'])
        if not findings:
            paper['_pending_reason'] = 'capsule_without_evidence'
            return None
        quotes, evidence_urls = map(list, zip(*findings))
        row = verified_row(paper, {}, quotes, list(dict.fromkeys(evidence_urls)), [])
        row.update(journal='Code Ocean · Software capsule', source='Code Ocean capsule evidence')
        return row
    capsule_links = []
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
        capsule_links.append(raw)
        contacts.extend(html_contacts(raw, corresponding_names, result.get('url', url)))
        if result.get('error'):
            errors.append('request_failed')
            continue
        if re.search(r'Checking your browser|Just a moment|Access Denied|sgcaptcha|Enable JavaScript and cookies', raw[:6000], re.I):
            errors.append('access_blocked')
            continue
        parser = legacy.Paragraphs()
        parser.feed(raw)
        if sum(map(len, parser.blocks)) < 2500:
            continue
        checked.append(result['url'])
        found = evidence_blocks(parser.blocks)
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
            quotes = evidence_blocks(blocks)
            if quotes:
                evidence_urls.append(source_url)
            elif not any(next(software_mentions(b), None) for b in blocks):
                # A paper can use MATLAB exclusively in its linked code.
                paper['_complete_negative'] = source_url
    if not quotes:
        findings = capsule_evidence(legacy.request, html='\n'.join(capsule_links))
        if findings:
            paper.pop('_complete_negative', None)
            quotes, evidence_urls = map(list, zip(*findings))
            row = verified_row(paper, meta, quotes, list(dict.fromkeys(evidence_urls)), contacts)
            row['source'] = 'OpenAlex metadata + Code Ocean capsule evidence'
            return row
    pdf_outcomes = []
    if not quotes:
        for url in pdf_urls(paper, PUBLISHERS):
            findings, outcome = read_pdf_evidence(url, PUBLISHERS, evidence_blocks)
            pdf_outcomes.append(outcome)
            log_stage('pdf_verification', doi=paper['doi'], host=urlparse(url).hostname, status=outcome)
            if findings:
                paper.pop('_complete_negative', None)
                quotes, evidence_urls = map(list, zip(*findings))
                return verified_row(paper, meta, quotes, list(dict.fromkeys(evidence_urls)), contacts)
            if outcome == 'pdf_rate_limited':
                break
        if pdf_outcomes:
            # Keep incomplete PDF checks available for retry or human review.
            paper.pop('_complete_negative', None)
    if not quotes and not checked and not paper.get('_complete_negative') and 'pdf_text_without_evidence' not in pdf_outcomes:
        excerpts, source = abstract_evidence(paper)
        if excerpts:
            row = verified_row(paper, meta, excerpts, [paper['doi']], contacts)
            row['source'] = source
            log_stage('verification', doi=paper['doi'], status='confirmed', evidence='abstract')
            return row
    status = 'confirmed' if quotes else 'unverified'
    if not quotes and paper.get('_complete_negative'):
        status = 'no_product_in_pmc_body'
    log_stage('verification', doi=paper['doi'], status=status,
              parsed=len(checked), blocked_or_failed=len(errors))
    if not quotes:
        if not paper.get('_complete_negative'):
            paper['_pending_sources'] = {
                'text_sources_checked': len(checked),
                'html_request_errors': dict(Counter(errors)),
                'pdf_outcomes': dict(Counter(pdf_outcomes)),
            }
            if pdf_outcomes:
                paper['_pending_reason'] = next((reason for reason in ('pdf_rate_limited', 'pdf_text_without_evidence')
                                                  if reason in pdf_outcomes), pdf_outcomes[0])
            elif checked:
                paper['_pending_reason'] = 'text_without_evidence'
            elif 'access_blocked' in errors:
                paper['_pending_reason'] = 'access_blocked'
            elif errors:
                paper['_pending_reason'] = 'full_text_request_failed'
            else:
                paper['_pending_reason'] = 'no_usable_text'
        return None
    return verified_row(paper, meta, quotes, evidence_urls, contacts)


def verified_row(paper, meta, quotes, evidence_urls, contacts):
    """Build the archive row from the cited evidence."""
    authors = paper.get('authorships', [])
    corresponding_names = [a.get('author', {}).get('display_name', '') for a in authors if a.get('is_corresponding')]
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
                quotes=' | '.join(quotes), products=software_products(' | '.join(quotes)),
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
    engine.save_contacts(pending, now)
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


def collect(engine, now=None, countries_override=None, *, period=None, period_limit=None, retry_history=None):
    now = now or utcnow()
    countries = set(countries_override or os.environ.get('COLLECT_COUNTRIES', DEFAULT_COUNTRIES).split(','))
    countries = sorted(c.strip().upper() for c in countries if c.strip())
    if any(c not in COUNTRIES for c in countries):
        raise ValueError('COLLECT_COUNTRIES must use ISO 3166-1 alpha-2 country codes.')
    countries = [country for country in countries if country in SEARCH_COUNTRIES]
    start = period['start'] if period is not None else publication_start(now)
    end = period['end'] if period is not None else os.environ.get('COLLECT_PUBLICATION_END', now.date().isoformat())
    if not date.fromisoformat(start) <= date.fromisoformat(end) <= now.date():
        raise ValueError('Collection end must be between its start and today.')
    max_pages = int(os.environ.get('COLLECT_MAX_PAGES', '2'))
    verify_limit = period_limit if period_limit is not None else int(os.environ.get('COLLECT_VERIFY_LIMIT', '150'))
    if not 1 <= max_pages <= 10 or not 1 <= verify_limit <= 1000:
        raise ValueError('Collection bounds are invalid.')
    cache = Path(os.environ.get('COLLECT_CACHE_DIR', str(Path(tempfile.gettempdir()) / 'blacklight-cache')))
    cache.mkdir(parents=True, exist_ok=True)
    legacy.CACHE = cache
    archived = load_papers(engine)
    controls = get_state(engine, 'manual_review_controls', {})
    known = {canonical_doi(r['doi']) for r in archived}
    if period is not None:
        known.update(period.get('negative_dois', []))
    print('Collecting papers for ' + ', '.join(countries) + '; existing verified papers: ' + str(len(archived)), flush=True)
    candidates, errors, searches, search_errors = {}, [], [], []
    window_count = int(os.environ.get('COLLECT_BACKFILL_MONTHS', '3'))
    if not 1 <= window_count <= 120:
        raise ValueError('COLLECT_BACKFILL_MONTHS must be 1-120.')
    previous_start = get_state(engine, 'backfill_publication_start',
                               get_state(engine, 'collection', {}).get('publication_start'))
    cursor = int(get_state(engine, 'backfill_cursor', 0)) if previous_start == start else 0
    windows, next_cursor = publication_windows(start, end, cursor, window_count)
    queue_only = period is None and os.environ.get('COLLECT_QUEUE_ONLY') == 'true'
    daily = period is None and (queue_only or os.environ.get('COLLECT_DAILY_BACKFILL') == 'true')
    if period is not None:
        windows = [(start, end)]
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
            params = {'filter': f'authorships.countries:{country.lower()},from_publication_date:{window_start},to_publication_date:{window_end},type:article|conference-paper|software',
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
                if (key and key not in known and not control(controls, key) and (p.get('type') in ('article', 'conference-paper')
                        or (p.get('type') == 'software' and CAPSULE_DOI.fullmatch(key)))
                        and window_start <= (p.get('publication_date') or '') <= window_end
                        and educational_countries(p)
                        and (period is None or country in educational_countries(p))):
                    p['doi'] = key
                    candidates[key] = p
            log_stage('openalex', **searches[-1], candidates=len(candidates),
                      capped=page == first_page + max_pages - 1 and searches[-1]['total'] > page * params['per-page'])
            total = searches[-1]['total']
            if page == 1 and total > min(500, max_pages * 100) and window_start < window_end:
                low, high = date.fromisoformat(window_start), date.fromisoformat(window_end)
                stride = 7 if (high - low).days >= 7 else 1
                while low <= high:
                    last = min(high, low + timedelta(days=stride - 1))
                    followups.append((low.isoformat(), last.isoformat(), country, term, 1))
                    low = last + timedelta(days=1)
                break
            more_pages = page * params['per-page'] < total if total else len(results) == params['per-page']
            if not more_pages:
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
    if period is not None:
        jobs = [tuple(job) for job in period['pending_searches']]
        job_groups = [jobs[:8]]
        pending = jobs[8:]
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        for group_index, jobs in enumerate(job_groups):
            while jobs:
                next_jobs = []
                for found, completed, failed, followups in pool.map(search_part, jobs):
                    candidates.update(found)
                    searches.extend(completed)
                    search_errors.extend(failed)
                    if daily or period is not None:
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
    if period is not None:
        pmc_pages = [(start, end, tuple(countries), cursor) for cursor in period['pending_pmc_pages']]
    if not queue_only and (daily or period is not None or os.environ.get('BACKFILL_LABEL')) and not rate_limited.is_set():
        unavailable = set()
        jobs = [(low, high, [historical_country] if daily else countries) for low, high in windows[1:]]
        jobs.append((*windows[0], countries))
        page_jobs = [(low, high, scope, None) for low, high, scope in jobs]
        if daily:
            page_jobs.extend(pmc_pages[:8])
            pmc_pages = pmc_pages[8:]
        if period is not None:
            page_jobs, pmc_pages = pmc_pages[:8], pmc_pages[8:]
        for index, (low, high, scope, cursor_mark) in enumerate(page_jobs):
            seed = next((row['doi'].removeprefix('https://doi.org/') for row in archived
                         if low <= row['publication_date'] <= high and set(scope).intersection(row['countries'])), None)
            found, counts, warnings = discover(low, high, scope, known, unavailable, seed,
                                               pending=pmc_pages if daily or period is not None else None, cursor=cursor_mark)
            log_stage('supplementary', start=low, end=high, sources=counts, resolved=len(found), warnings=len(warnings))
            search_errors.extend(warnings)
            for source, count in counts.items():
                index_searches[source] = index_searches.get(source, 0) + count
            for doi, paper in found.items():
                if (control(controls, doi) or not set(scope).intersection(educational_countries(paper))
                        or not low <= (paper.get('publication_date') or '') <= high
                        or (paper.get('type') not in ('article', 'conference-paper') and not
                            (paper.get('type') == 'preprint' and doi.startswith('https://doi.org/10.48550/arxiv.')))):
                    continue
                candidates[doi] = paper
                if index < len(jobs) - 1:
                    historical_candidates[doi] = paper
    # Rotate unresolved candidates rather than checking the same newest papers every day.
    attempts = get_state(engine, 'verification_attempts', {})
    source_queue = period['pending_verification'] if period is not None else get_state(engine, 'pending_verification', {})
    held = {doi: value for doi, value in source_queue.items()
            if (control(controls, doi) or {}).get('state') == 'pending'}
    if daily:
        for doi, paper in source_queue.items():
            if (doi not in known and not control(controls, doi) and start <= paper.get('publication_date', '') <= end
                    and set(countries).intersection(educational_countries(paper))):
                candidates.setdefault(doi, paper)
    if period is not None:
        # Resolve old metadata in batches and keep unresolved assignments queued.
        backlog = {doi: tried for doi, tried in source_queue.items() if doi not in known and not control(controls, doi)}
        for doi in candidates:
            backlog.setdefault(doi, '')
        history = retry_history if retry_history is not None else dict(attempts)
        cutoff = now - RETRY_INTERVAL
        due = {doi: last for doi, tried in backlog.items()
               if (last := due_time(doi, tried, history, cutoff)) is not None}
        scheduled = sorted(due, key=lambda doi: (due[doi], doi))[:verify_limit]
        pending_reasons = {}
        missing = [doi for doi in scheduled if doi not in candidates]
        if missing and rate_limited.is_set():
            scheduled = [doi for doi in scheduled if doi in candidates]
        elif missing:
            recovered, warnings = lookup_dois(missing, countries, lookup_failures=pending_reasons)
            candidates.update((doi, p) for doi, p in recovered.items()
                              if start <= (p.get('publication_date') or '') <= end
                              and set(countries).intersection(educational_countries(p))
                              and eligible_document(doi, p.get('type')))
            search_errors.extend(warnings)
            for doi in missing:
                if doi not in candidates:
                    reason = 'metadata_outside_scope' if doi in recovered else 'metadata_not_returned'
                    pending_reasons.setdefault(doi, reason)
        selected = [candidates[doi] for doi in scheduled if doi in candidates]
        for doi in scheduled:
            backlog[doi] = timestamp(now)
            history[doi] = backlog[doi]
    else:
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
    pending_sources = {}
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
                reason = p.pop('_pending_reason', None)
                sources = p.pop('_pending_sources', None)
                if period is not None and not row and not p.get('_complete_negative'):
                    pending_reasons[p['doi']] = reason or 'unverified_reason_unknown'
                    if sources:
                        pending_sources[p['doi']] = sources
            except Exception as exc:
                verification_failures += 1
                if period is not None:
                    pending_reasons[p['doi']] = 'verification_error'
                log_stage('verification', doi=p['doi'], status='error', error=type(exc).__name__)
            if completed % 25 == 0:
                print(f'Verified {completed}/{len(selected)} candidates; confirmed: {len(confirmed)}', flush=True)
    if verification_failures:
        # Never publish a failed candidate. Preserve independent, verified
        # rows, but fail closed if the verifier produced no usable rows.
        target = search_errors if confirmed else errors
        target.append(f'Full-text verification failed for {verification_failures} candidates')
    added = save_papers(engine, confirmed, now)
    log_stage('snapshot', confirmed=len(confirmed), added=added)
    contacts_refreshed = 0
    if period is None and not queue_only and os.environ.get('COLLECT_REFRESH_CONTACTS', '1') == '1':
        contacts_refreshed = refresh_contacts(engine, archived, now)
    report = dict(completed_at=timestamp(now), countries=countries, searches=len(searches),
                  candidates=len(candidates), verified=len(selected), new=added, errors=errors,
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
        set_state(engine, 'pending_verification', outstanding | held)
        set_state(engine, 'pending_searches', list(dict.fromkeys(map(tuple, pending))))
        set_state(engine, 'pending_pmc_pages', list(dict.fromkeys(pmc_pages)))
        report['pending_pmc_pages'] = len(set(pmc_pages))
        report['pending_searches'] = len(set(map(tuple, pending)))
        report['awaiting_first_verification'] = sum(doi not in attempts for doi in outstanding)
        report['awaiting_reverification'] = len(outstanding) - report['awaiting_first_verification']
    if period is not None:
        negatives = {p['doi']: p['_complete_negative'] for p in selected if p.get('_complete_negative')}
        for doi in negatives.keys() | {r['doi'] for r in confirmed}:
            backlog.pop(doi, None)
        retained = backlog | held
        diagnostics = {doi: record for doi, record in period.get('awaiting_history', {}).items() if doi in retained}
        assigned_at = timestamp(now)
        for doi, reason in pending_reasons.items():
            record = diagnostics.setdefault(doi, {'first_recorded_at': assigned_at, 'reason_counts': {}})
            counts = record['reason_counts']
            counts[reason] = counts.get(reason, 0) + 1
            record.update(last_recorded_at=assigned_at, last_reason=reason)
            if doi in pending_sources:
                record['last_source_checks'] = pending_sources[doi]
            log_stage('awaiting', doi=doi, reason=reason, assigned_at=assigned_at, country=period['country'],
                      month=period['start'][:7])
        period.update(pending_searches=list(dict.fromkeys(map(tuple, pending))),
                      pending_pmc_pages=list(dict.fromkeys(job[3] for job in pmc_pages)),
                      pending_verification=retained, awaiting_history=diagnostics,
                      negative_dois={**period.get('negative_dois', {}), **negatives},
                      updated_at=timestamp(now))
        report['scheduled'] = len(scheduled)
        report['pending_reasons'] = dict(Counter(pending_reasons.values()))
    if period is not None or queue_only or searches or (daily and (confirmed or outstanding or pending)):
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
