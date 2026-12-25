"""Usage evidence from public Code Ocean capsules."""
import json
import re
from html import unescape
from urllib.parse import unquote

DATACITE = 'https://api.datacite.org/dois/'
CAPSULE_DOI = re.compile(r'https://doi\.org/(10\.24433/co\.\d+(?:\.v\d+)?)', re.I)
LINKED_CAPSULE_DOI = re.compile(CAPSULE_DOI.pattern + r'(?=$|[\s<"\'?#])', re.I)
CAPSULE_URL = re.compile(r'https://(?:www\.)?codeocean\.com/capsule/\d+(?:/tree/v\d+)?(?=$|[\s<"\'/?#])', re.I)


def evidence(request, doi='', html=''):
    findings = []
    if not doi:
        for suffix in list(dict.fromkeys(LINKED_CAPSULE_DOI.findall(unescape(html))))[:3]:
            findings.extend(evidence(request, doi='https://doi.org/' + suffix.lower()))
    if match := CAPSULE_DOI.fullmatch(doi):
        metadata_url = DATACITE + match[1]
        try:
            metadata = json.loads(request(metadata_url).get('body', ''))['data']['attributes']
        except (ValueError, KeyError, TypeError):
            return []
        for item in metadata.get('descriptions', []):
            for sentence in re.split(r'(?<=[.!?])\s+', item.get('description', '')):
                if re.search(r'\b(?:MATLAB|Simulink)\s+(?:source code|scripts?|models?|toolbox)\b', sentence, re.I):
                    findings.append(('Code Ocean capsule description: ' + sentence, metadata_url))
        html = metadata.get('url') or ''
    for url in list(dict.fromkeys(CAPSULE_URL.findall(unescape(html))))[:3]:
        response = request(url)
        if response.get('error'):
            continue
        body = unquote(unescape(response.get('body', '')))
        files = re.findall(r'(?:/blob/v\d+/|/tree/v\d+/)([\w./ -]+\.(?:slx|mlx))(?=["\'?#<\s]|$)', body, re.I)
        for path in list(dict.fromkeys(files))[:6]:
            product = 'Simulink' if path.lower().endswith('.slx') else 'MATLAB'
            findings.append((f'Code Ocean public files: {product} file {path}', url))
        if re.search(r'\bmatlab\s+-batch\b', body, re.I):
            findings.append(('Code Ocean execution command: matlab -batch', url))
    return findings
