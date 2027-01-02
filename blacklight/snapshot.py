"""Validated CSV snapshot used by Flask and the collection job; no database connection."""
import csv
import gzip
import hashlib
import io
import json
import re
from datetime import date
from pathlib import Path

from .review_controls import control
from .taxonomy import apply_field_review, normalize_fields

ROOT = Path(__file__).resolve().parents[1] / 'data'
# This DOI identifies the whole Canadian Spine Society abstract collection.
EXCLUDED_DOIS = {'https://doi.org/10.1503/cjs.006523'}
LISTS = ['fields', 'countries', 'universities', 'authors', 'first_author_countries',
         'corresponding_author_countries', 'corresponding_names', 'corresponding_authors',
         'products', 'evidence_urls']
COLUMNS = ['doi', 'title', 'publication_date', 'journal', *LISTS, 'affiliations', 'quotes',
           'source_url', 'checked_date', 'source', 'discovered_at', 'contact_checked_date']


MAX_CSV_BYTES = 95_000_000

MATLAB_RELEASE = re.compile(
    r'\bMATLAB[®™]?(?:[ \t]*/[ \t]*Simulink[®™]?)?'
    r'(?:[ \t]+(?:software|suite)\b)?[ \t,(:]*'
    r'(?:(?:version|ver|release)\b[ \t.:=]*)?'
    r'(?:v?\d+(?:\.[ \t]*\d+)+[ \t(,]+)?'
    r'(R\d{4}[ab])\b',
    re.IGNORECASE,
)


def matlab_releases(quotes, publication_date):
    """Project explicit MATLAB release mentions from archived evidence."""
    publication_year = int(publication_date[:4])
    return sorted({
        'R' + match[1:].lower()
        for match in MATLAB_RELEASE.findall(quotes)
        if 2006 <= int(match[1:5]) <= publication_year
    })


def csv_records(rows):
    output = io.StringIO(newline='')
    writer = csv.DictWriter(output, fieldnames=COLUMNS, lineterminator='\n')

    def record():
        value = output.getvalue().replace('\r\n', '\n').replace('\r', '\n').encode('utf-8')
        output.seek(0)
        output.truncate()
        return value

    writer.writeheader()
    yield record()
    for row in rows:
        values = {key: row.get(key, '') for key in COLUMNS}
        values.update({key: json.dumps(row.get(key, []), ensure_ascii=False, separators=(',', ':')) for key in LISTS})
        writer.writerow(values)
        yield record()


def encode(rows):
    return b''.join(csv_records(sorted(rows, key=lambda row: row['doi'].lower())))


def snapshot_files(state):
    names = state.get('snapshot_files')
    if names is None:
        return None
    if (not isinstance(names, list) or not names or
            any(not isinstance(name, str) or not re.fullmatch(r'papers(?:-[0-9]{3,})?\.csv', name) for name in names)
            or len(set(names)) != len(names)):
        raise ValueError('Invalid snapshot file list.')
    return names


def read(directory=ROOT, *, normalize=True):
    directory = Path(directory)
    state = json.loads((directory / 'collection.json').read_text(encoding='utf-8'))
    names = snapshot_files(state)
    if names is None:
        names = ['papers.csv' if (directory / 'papers.csv').exists() else 'papers.csv.gz']
    digest = hashlib.sha256()

    def records():
        for name in names:
            raw = (directory / name).read_bytes()
            if name.endswith('.gz'):
                raw = gzip.decompress(raw)
            digest.update(raw)
            reader = csv.DictReader(io.StringIO(raw.decode('utf-8-sig')))
            if reader.fieldnames != COLUMNS:
                raise ValueError('Invalid paper CSV columns.')
            yield from reader

    rows, seen = [], set()
    for row in records():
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
        override = control(state.get('manual_review_controls'), row['doi']) or {}
        manual = override.get('matlab_releases', '') if override.get('state') == 'published' else ''
        row['matlab_releases'] = sorted(set(matlab_releases(row['quotes'], row['publication_date']))
                                        | set(filter(None, manual.split(', '))))
        rows.append(row)
    if state.get('dataset_sha256') != digest.hexdigest():
        raise ValueError('CSV and collection manifest do not match.')
    return rows, state


class SnapshotStore:
    """In-memory adapter for the existing collector's storage operations."""
    def __init__(self, rows, state):
        self.rows = {row['doi'].lower(): dict(row) for row in rows}
        self.state = dict(state)

    def load_papers(self):
        return [dict(row) for row in self.rows.values()]

    def save_contacts(self, rows, now):
        # Contact enrichment may update an existing manual record without
        # replacing the reviewer's products, quotation or source.
        updates = []
        for row in rows:
            previous = self.rows.get(row['doi'].lower())
            if previous:
                updates.append(dict(previous, corresponding_authors=row['corresponding_authors'],
                                    contact_checked_date=row['contact_checked_date']))
        self.save_papers(updates, now, manual=True)

    def save_papers(self, rows, now, *, manual=False):
        added = 0
        for row in rows:
            key = row['doi'].lower()
            if key in EXCLUDED_DOIS or (not manual and control(self.state.get('manual_review_controls'), key)):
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
    import tempfile

    # Put newly discovered papers at the end so they fill the latest file first.
    ordered = sorted(rows, key=lambda row: (row.get('discovered_at', ''), row['doi'].lower()))
    records = csv_records(ordered)
    header = next(records)
    digest = hashlib.sha256()
    filenames = []
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        staging = Path(temp)

        def save_part(payload):
            name = 'papers.csv' if not filenames else f'papers-{len(filenames) + 1:03d}.csv'
            (staging / name).write_bytes(payload)
            digest.update(payload)
            filenames.append(name)

        part = bytearray(header)
        for record in records:
            if len(header) + len(record) > MAX_CSV_BYTES:
                raise ValueError('A single paper exceeds the snapshot CSV size limit.')
            if len(part) + len(record) > MAX_CSV_BYTES:
                save_part(part)
                part = bytearray(header)
            part.extend(record)
        save_part(part)
        manifest = dict(state, dataset_sha256=digest.hexdigest(), snapshot_files=filenames)
        (staging / 'collection.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + '\n', encoding='utf-8')
        read(staging, normalize=False)
        for name in filenames:
            if not (directory / name).exists() or (directory / name).read_bytes() != (staging / name).read_bytes():
                (staging / name).replace(directory / name)
        (staging / 'collection.json').replace(directory / 'collection.json')
        for path in directory.glob('papers-*.csv'):
            if re.fullmatch(r'papers-[0-9]{3,}\.csv', path.name) and path.name not in filenames:
                path.unlink()
        (directory / 'papers.csv.gz').unlink(missing_ok=True)
