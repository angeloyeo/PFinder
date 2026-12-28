"""OpenAlex topic trends and tracked terms for the standalone preview."""
import hashlib
import json
import re
import unicodedata

from .taxonomy import FIELDS

RULES = {
    'Digital Twin': r'digital[-\s]+twins?',
    'Physics-Informed Neural Network': r'physics[-\s]+informed[-\s]+neural[-\s]+networks?|(?-i:PINNs?)',
    'Model Predictive Control': r'model[-\s]+predictive[-\s]+control(?:ler)?s?',
    'Reinforcement Learning': r'reinforcement[-\s]+learning',
    'Fault Diagnosis': r'fault[-\s]+diagnos(?:is|es|tics?)',
    'Sensor Fusion': r'(?:multi[-\s]?)?sensor[-\s]+fusion',
    'Transfer Learning': r'transfer[-\s]+learning',
    'Finite Element Analysis': r'finite[-\s]+element[-\s]+(?:analys(?:is|es)|methods?|models?|modeling|modelling|simulations?)',
    'Federated Learning': r'federated[-\s]+learning',
    'Microgrid': r'micro[-\s]?grids?',
    'State of Health': r'state[-\s]+of[-\s]+health',
    'Condition Monitoring': r'condition[-\s]+monitoring',
}
PATTERNS = {k: re.compile(r'\b(?:' + v + r')\b', re.I) for k, v in RULES.items()}


def mentions(text):
    normalized = re.sub('[‐‑‒–—−]', '-', unicodedata.normalize('NFKC', text))
    return {key: hit[0] for key, pattern in PATTERNS.items() if (hit := pattern.search(normalized))}


def rules_version():
    return hashlib.sha256(json.dumps(RULES).encode()).hexdigest()[:12]


def read_topic_annotations(annotations):
    """Read the shared topic vocabulary and deduplicate assignments per DOI."""
    with annotations.open(encoding='utf8') as stream:
        header = json.loads(next(stream))
        catalog = {key: {'name': entry[0]} for key, entry in header['catalog'].items() if entry[0]}
        works = {doi.lower(): list(dict.fromkeys(key for key in annotation[0] if key in catalog))
                 for doi, annotation in map(json.loads, stream)}
    return catalog, works


def topic_archive(rows, annotations):
    """Include MATLAB and Simulink papers, even without OpenAlex topics."""
    catalog, works = read_topic_annotations(annotations)
    papers = []
    for row in rows:
        if not {'MATLAB', 'Simulink'}.intersection(row['products']):
            continue
        papers.append({
            'doi': row['doi'], 'title': row['title'], 'date': row['publication_date'],
            'countries': row['countries'], 'universities': row['universities'],
            'fields': row['fields'], 'topics': works.get(row['doi'].lower(), []),
            'products': row['products'],
        })
    return {'fields': FIELDS, 'catalog': catalog, 'papers': papers}
