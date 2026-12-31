"""Read a bounded set of public PDF sources during evidence verification."""
import io
import re
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

from pypdf import PdfReader
from pypdf.errors import PyPdfError

MAX_BYTES = 12 * 1024 * 1024
MAX_PAGES = 40
MAX_SOURCES = 2
BODY_HEADING = re.compile(r'^\s*(?:\d+(?:\.\d+)*[.)]?\s+)?(?:introduction|methods|methodology|materials and methods|results|experimental setup)\s*[.:]?\s*$', re.I | re.M)
REFERENCES = re.compile(r'^\s*(?:\d+[.)]?\s+)?(?:references|bibliography|literature cited)\s*[.:]?\s*$', re.I | re.M)


def allowed(url, hosts):
    parsed = urlparse(url)
    return parsed.scheme == 'https' and parsed.hostname in hosts and not parsed.username and not parsed.password


def candidate_urls(paper, hosts):
    locations = [paper.get('best_oa_location'), paper.get('primary_location'), *(paper.get('locations') or [])]
    candidates = []
    for location in locations:
        location = location or {}
        url = location.get('pdf_url') or ''
        if url and location.get('is_oa') is not False and allowed(url, hosts):
            candidates.append(url)
    match = re.fullmatch(r'https://doi\.org/10\.48550/arxiv\.(\d{4}\.\d{4,5})', paper.get('doi') or '', re.I)
    if match:
        candidates.append('https://arxiv.org/pdf/' + match[1])
    return list(dict.fromkeys(candidates))[:MAX_SOURCES]


def download(url, hosts):
    class PublicRedirect(HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            if not allowed(newurl, hosts):
                raise URLError('PDF redirect outside allowed sources')
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    req = Request(url, headers={'Accept': 'application/pdf', 'User-Agent': 'BlackLightPaperMonitor/1.0'})
    with build_opener(PublicRedirect()).open(req, timeout=15) as response:
        data = response.read(MAX_BYTES + 1)
        return data, response.url


def read_evidence(url, hosts, evidence_blocks):
    """Return page-specific evidence and a diagnostic for this source."""
    try:
        data, final_url = download(url, hosts)
    except HTTPError as exc:
        if exc.code == 429:
            return [], 'pdf_rate_limited'
        return [], 'pdf_access_blocked' if exc.code in (401, 402, 403) else 'pdf_request_failed'
    except (OSError, ValueError):
        return [], 'pdf_request_failed'
    if len(data) > MAX_BYTES:
        return [], 'pdf_size_limit'
    if not data.startswith(b'%PDF-'):
        return [], 'pdf_unexpected_response'

    pages_read = 0
    body_found = False
    extracted = False
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            return [], 'pdf_encrypted'
        for number, page in enumerate(reader.pages[:MAX_PAGES], 1):
            content = page.get_contents()
            if content is None:
                continue
            if len(content.get_data()) > MAX_BYTES:
                return [], 'pdf_size_limit'
            page_text = page.extract_text() or ''
            pages_read += 1
            extracted |= bool(page_text.strip())
            if not body_found:
                heading = BODY_HEADING.search(page_text)
                if not heading:
                    continue
                body_found = True
                page_text = page_text[heading.end():]
            references = REFERENCES.search(page_text)
            if references:
                page_text = page_text[:references.start()]
            sentences = re.split(r'(?<=[.!?])\s+', ' '.join(page_text.split()))
            findings = evidence_blocks([
                sentence for sentence in sentences
                if re.search(r'\b(?:used|using|implemented|performed|developed|processed|computed|calculated|simulated|analy[sz]ed|conducted|carried out)\b', sentence, re.I)
            ])
            if findings:
                return [(quote, final_url.split('#', 1)[0] + f'#page={number}') for quote in findings], 'pdf_confirmed'
            if references:
                break
    except (PyPdfError, ValueError, OSError, KeyError, IndexError, TypeError, NotImplementedError):
        return [], 'pdf_parse_failed'
    if not extracted or not pages_read:
        return [], 'pdf_no_extractable_text'
    if not body_found:
        return [], 'pdf_body_not_identified'
    return [], 'pdf_text_without_evidence'
