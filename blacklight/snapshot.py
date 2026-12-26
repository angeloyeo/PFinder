"""Validated CSV snapshot used by Flask and the collection job; no database connection."""
import csv
import gzip
import hashlib
import io
import json
from datetime import date
from pathlib import Path

from .taxonomy import apply_field_review, normalize_fields

ROOT = Path(__file__).resolve().parents[1] / 'data'
# This DOI identifies the whole Canadian Spine Society abstract collection.
EXCLUDED_DOIS = {'https://doi.org/10.1503/cjs.006523'}
LISTS = ['fields', 'countries', 'universities', 'authors', 'first_author_countries',
         'corresponding_author_countries', 'corresponding_names', 'corresponding_authors',
         'products', 'evidence_urls']
COLUMNS = ['doi', 'title', 'publication_date', 'journal', *LISTS, 'affiliations', 'quotes',
           'source_url', 'checked_date', 'source', 'discovered_at', 'contact_checked_date']


def encode(rows):
    output = io.StringIO(newline='')
    writer = csv.DictWriter(output, fieldnames=COLUMNS, lineterminator='\n')
    writer.writeheader()
    for row in sorted(rows, key=lambda r: r['doi'].lower()):
        values = {key: row.get(key, '') for key in COLUMNS}
        values.update({key: json.dumps(row.get(key, []), ensure_ascii=False, separators=(',', ':')) for key in LISTS})
        writer.writerow(values)
    return output.getvalue().replace('\r\n', '\n').replace('\r', '\n').encode('utf-8')


def read(directory=ROOT, *, normalize=True):
    directory = Path(directory)
    plain = directory / 'papers.csv'
    raw = plain.read_bytes() if plain.exists() else gzip.decompress((directory / 'papers.csv.gz').read_bytes())
    reader = csv.DictReader(io.StringIO(raw.decode('utf-8-sig')))
    if reader.fieldnames != COLUMNS:
        raise ValueError('Invalid paper CSV columns.')
    rows, seen = [], set()
    for row in reader:
        if None in row or any(value is None for value in row.values()):
            raise ValueError('Invalid paper CSV row.')
        for key in LISTS:
            row[key] = json.loads(row[key])
            if not isinstance(row[key], list):
                raise ValueError('Invalid list column: ' + key)
            if key != 'corresponding_authors' and any(not isinstance(v, str) for v in row[key]):
                raise ValueError('Invalid list values: ' + key)
        if not row['doi'].startswith('https://doi.org/') or row['doi'].lower() in seen or not row['title'] or not row['quotes']:
            raise ValueError('Invalid or duplicate verified paper.')
        date.fromisoformat(row['publication_date'])
        for contact in row['corresponding_authors']:
            if not isinstance(contact, dict) or not all(isinstance(contact.get(k), str) for k in ['name', 'email', 'source_url']):
                raise ValueError('Invalid corresponding author record.')
        seen.add(row['doi'].lower())
        if row['doi'].lower() in EXCLUDED_DOIS:
            continue
        if normalize:
            row['fields'] = normalize_fields(row)
        rows.append(row)
    state = json.loads((directory / 'collection.json').read_text(encoding='utf-8'))
    digest = hashlib.sha256(raw).hexdigest()
    if state.get('dataset_sha256') != digest:
        raise ValueError('CSV and collection manifest do not match.')
    return rows, state


class SnapshotStore:
    """In-memory adapter for the existing collector's storage operations."""
    def __init__(self, rows, state):
        self.rows = {row['doi'].lower(): dict(row) for row in rows}
        self.state = dict(state)

    def load_papers(self):
        return [dict(row) for row in self.rows.values()]

    def save_papers(self, rows, now):
        added = 0
        for row in rows:
            key = row['doi'].lower()
            if key in EXCLUDED_DOIS:
                continue
            previous = self.rows.get(key)
            row = dict(row)
            row['fields'] = apply_field_review(key, row.get('fields', []))
            row['discovered_at'] = previous['discovered_at'] if previous else now.isoformat()
            self.rows[key] = row
            added += previous is None
        return added

    def get_state(self, key, default=None):
        return self.state.get(key, default)

    def set_state(self, key, value):
        self.state[key] = value


def write(directory, rows, state):
    directory = Path(directory)
    raw = encode(rows)
    manifest = dict(state, dataset_sha256=hashlib.sha256(raw).hexdigest())
    # Write temporary files and verify both before replacing the existing pair.
    import tempfile
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        staging = Path(temp)
        filename = 'papers.csv.gz' if len(raw) >= 100_000_000 else 'papers.csv'
        other_filename = 'papers.csv' if filename.endswith('.gz') else 'papers.csv.gz'
        (staging / filename).write_bytes(gzip.compress(raw, mtime=0) if filename.endswith('.gz') else raw)
        (staging / 'collection.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + '\n', encoding='utf-8')
        read(staging)
        (staging / filename).replace(directory / filename)
        (directory / other_filename).unlink(missing_ok=True)
        (staging / 'collection.json').replace(directory / 'collection.json')
