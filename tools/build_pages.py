"""Build the static search website from the validated CSV snapshot."""
import json
import hashlib
import shutil
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path

from jinja2 import Environment, FileSystemLoader, select_autoescape
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from blacklight.snapshot import read
from blacklight.filters import SEARCH_COUNTRIES, FIELDS


def archive_distribution(rows):
    published = Counter()
    fields = defaultdict(Counter)
    for row in rows:
        month = row['publication_date'][:7]
        published[month] += 1
        for field in set(row['fields']):
            counts = fields[month, field]
            counts['papers'] += 1
            counts['matlab'] += 'MATLAB' in row['products']
            counts['simulink'] += 'Simulink' in row['products']
    return {
        'published': [{'month': month, 'papers': count} for month, count in sorted(published.items())],
        'field_months': {'published': [
            {'month': month, 'field': field, **counts}
            for (month, field), counts in sorted(fields.items())
        ]},
    }

def build(output=None):
    output = Path(output or ROOT / '_site')
    rows, state = read(ROOT / 'data')
    rss_url = json.loads((ROOT / 'rss/site-config.json').read_text(encoding='utf-8')).get('rss_url', '')
    if rss_url:
        from urllib.parse import urlsplit
        parsed = urlsplit(rss_url)
        if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError('RSS service URL must be a public HTTPS base URL.')
    output.mkdir(parents=True, exist_ok=True)
    (output / 'data').mkdir(exist_ok=True)
    shutil.copytree(ROOT / 'static', output / 'static', dirs_exist_ok=True)
    environment = Environment(loader=FileSystemLoader(ROOT / 'templates'), autoescape=select_autoescape(['html']))
    def asset_url(endpoint, filename):
        version = hashlib.sha256((ROOT / 'static' / filename).read_bytes()).hexdigest()[:16]
        return 'static/' + filename + '?v=' + version
    html = environment.get_template('index.html').render(csrf_token='', url_for=asset_url)
    (output / 'index.html').write_text(html, encoding='utf-8')
    revision = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=ROOT, capture_output=True, text=True).stdout.strip()
    dataset = {'papers': rows, 'latest_dois': state.get('latest_dois', []),
               'metadata': {'countries': [{'code': code, 'name': name} for code, name in SEARCH_COUNTRIES.items()],
                   'fields': FIELDS, 'coverage': sorted({country for row in rows for country in row['countries']}),
                   'universities': sorted({name for row in rows for name in row['universities']}),
                   'university_countries': state.get('university_countries', {}),
                   'archive_publication_start': min((row['publication_date'] for row in rows), default=''),
                   'archive_publication_end': max((row['publication_date'] for row in rows), default=''),
                   'total': len(rows), 'alerts_available': bool(rss_url), 'rss_url': rss_url, 'collection': state.get('collection', {}),
                   'source_revision': revision, 'dataset_sha256': state['dataset_sha256']}}
    (output / 'data/papers.json').write_text(json.dumps(dataset, ensure_ascii=False), encoding='utf-8')
    (output / 'data/metadata.json').write_text(json.dumps(dataset['metadata'], ensure_ascii=False), encoding='utf-8')
    summary = json.dumps(archive_distribution(rows), ensure_ascii=False, separators=(',', ':'))
    (output / 'data/dashboard.json').write_text(summary, encoding='utf-8')
    shutil.copy2(ROOT / 'data/collection.json', output / 'data/collection.json')
    (output / '.nojekyll').touch()
    print('Built GitHub Pages website with ' + str(len(rows)) + ' verified papers.')
    return output


if __name__ == '__main__':
    build()
