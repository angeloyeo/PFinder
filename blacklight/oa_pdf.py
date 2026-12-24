"""Bounded fallback for explicitly open PDF locations, never a paywall bypass."""
import io
import re
from urllib.error import HTTPError
from urllib.parse import urlparse
from urllib.request import Request, HTTPRedirectHandler, build_opener

from pypdf import PdfReader

MAX_BYTES = 10_000_000
MAX_PAGES = 60
MAX_TEXT = 200_000
REFERENCES = re.compile(r'^\s*(?:\d+(?:\.\d+)*\.?\s*)?(?:References|Bibliography)\s*$', re.I | re.M)


def permitted(url, publishers):
    try:
        parsed = urlparse(url)
        port = parsed.port
    except (ValueError, TypeError):
        return False
    return (parsed.scheme == 'https' and parsed.hostname in publishers
            and not parsed.username and not parsed.password and port in (None, 443))


def pdf_locations(paper, publishers, blocked_hosts):
    """Only follow PDF URLs already labelled open access by OpenAlex."""
    locations = [paper.get('best_oa_location'), *paper.get('locations', [])]
    seen = set()
    for location in locations:
        if not location or location.get('is_oa') is not True:
            continue
        url = location.get('pdf_url') or ''
        if url and url not in seen and permitted(url, publishers) and urlparse(url).hostname not in blocked_hosts:
            seen.add(url)
            yield url


class RestrictedRedirect(HTTPRedirectHandler):
    def __init__(self, publishers, blocked_hosts):
        self.publishers, self.blocked_hosts = publishers, blocked_hosts

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not permitted(newurl, self.publishers) or urlparse(newurl).hostname in self.blocked_hosts:
            raise HTTPError(newurl, code, 'Open PDF redirect outside permitted host', headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def extract_pdf(payload):
    if not payload.startswith(b'%PDF-') or len(payload) > MAX_BYTES:
        return []
    reader = PdfReader(io.BytesIO(payload))
    if reader.is_encrypted or len(reader.pages) > MAX_PAGES:
        return []
    blocks, characters = [], 0
    for page in reader.pages:
        # PDF extraction does not guarantee complete paragraph or section boundaries.
        text = page.extract_text() or ''
        heading = REFERENCES.search(text)
        if heading:
            text = text[:heading.start()]
        characters += len(text)
        if characters > MAX_TEXT:
            return []
        blocks.extend(' '.join(part.split()) for part in re.split(r'\n\s*\n', text) if part.strip())
        if heading:
            break
    return blocks


def pdf_body(url, publishers, blocked_hosts):
    opener = build_opener(RestrictedRedirect(publishers, blocked_hosts))
    req = Request(url, headers={'User-Agent': 'PFinder (academic literature discovery)',
                                'Accept': 'application/pdf'})
    with opener.open(req, timeout=15) as response:
        if not permitted(response.url, publishers) or urlparse(response.url).hostname in blocked_hosts:
            return [], ''
        if 'pdf' not in response.headers.get('Content-Type', '').lower():
            return [], ''
        payload = response.read(MAX_BYTES + 1)
        return extract_pdf(payload), response.url
