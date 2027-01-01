"""Build a bounded private review import from existing verification checkpoints."""
import argparse
import csv
import json
import os
import re
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from blacklight.code_ocean import CAPSULE_DOI
from blacklight.collector import educational_countries
from blacklight.discovery import canonical_doi, lookup_dois
from blacklight.filters import SEARCH_COUNTRIES
from blacklight.legacy_monitor import abstract
from blacklight.review_controls import control
from blacklight.snapshot import EXCLUDED_DOIS, ROOT
from tools.backfill_queue import archive_dois


PRODUCT = re.compile(r'(?<![a-z])(?:matlab|simulink)(?![a-z])', re.I)
WORK_FIELDS = ('id', 'doi', 'title', 'publication_date', 'type', 'is_retracted', 'authorships',
               'primary_location', 'abstract_inverted_index')


def work_records(path):
    """Accept saved OpenAlex works or API results, including a mixed offline cache."""
    for item in sorted(path.iterdir()) if path.is_dir() else [path]:
        if not item.is_file():
            continue
        try:
            if item.suffix == '.jsonl':
                with item.open(encoding='utf-8') as stream:
                    for line in stream:
                        if line.strip():
                            record = json.loads(line)
                            if isinstance(record, dict):
                                yield record
                continue
            with item.open('rb') as stream:
                if path.is_dir() and stream.read(64).lstrip()[:1] not in (b'[', b'{'):
                    continue
                stream.seek(0)
                data = json.load(stream)
        except (ValueError, UnicodeError):
            if path.is_dir():
                continue
            raise
        records = data.get('results', [data]) if isinstance(data, dict) else data
        if isinstance(records, list):
            yield from (record for record in records if isinstance(record, dict))


def work_quality(work):
    return sum(bool(work.get(key)) for key in WORK_FIELDS)


def publication_metadata(work):
    if not all(work.get(key) for key in ('doi', 'title', 'publication_date', 'type', 'authorships')):
        return None
    paper = {key: work[key] for key in WORK_FIELDS if key in work}
    paper['authorships'] = []
    for author in work['authorships']:
        short = {k: author[k] for k in ('author_position', 'is_corresponding', 'raw_affiliation_strings') if k in author}
        short['author'] = {'display_name': (author.get('author') or {}).get('display_name', '')}
        short['institutions'] = [{k: i[k] for k in ('display_name', 'type', 'country_code') if k in i}
                                 for i in author.get('institutions') or []]
        paper['authorships'].append(short)
    source = (work.get('primary_location') or {}).get('source') or {}
    paper['primary_location'] = {'source': {'display_name': source.get('display_name') or ''}}
    # For large collaborative works the publication job resolves the DOI separately.
    if len(sql_value(paper).encode('utf-8')) > 48_000:
        return None
    return paper


def strings(values):
    if isinstance(values, str):
        values = [values]
    return [text.strip() for text in values or [] if isinstance(text, str) and text.strip()]


def recorded_date(value):
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value).date().isoformat()
        except ValueError:
            pass
    return None


def add_report(reports, doi, record):
    """Keep source material across runs and use the last reported verifier outcome."""
    if record.get('stage') not in (None, 'verification'):
        return
    status = record.get('status')
    result = reports.setdefault(doi, {})
    if status in ('unverified', 'error', 'confirmed', 'no_product_in_pmc_body'):
        for key in ('parsed', 'blocked_or_failed', 'error', 'hold_reason'):
            result.pop(key, None)
        result['status'] = status
        for key in ('parsed', 'blocked_or_failed'):
            if type(record.get(key)) is int and record[key] >= 0:
                result[key] = record[key]
        if status == 'error' and isinstance(record.get('error'), str):
            result['error'] = record['error']
    if isinstance(record.get('hold_reason'), str) and record['hold_reason'].strip():
        result['hold_reason'] = record['hold_reason'].strip()
    for key in ('sentences', 'evidence_urls', 'supplementary_urls', 'capsule_urls'):
        values = strings(record.get(key))
        if key == 'sentences':
            values += strings(record.get('quotes'))
        if values:
            result[key] = list(dict.fromkeys(result.get(key, []) + values))


def candidate(doi, country, checkpoint, work, report, softcite, attempted, scheduled):
    links, hints = {}, []

    def link(label, url):
        if not isinstance(url, str):
            return
        try:
            parsed = urlsplit(url)
        except ValueError:
            return
        if parsed.scheme in ('http', 'https') and parsed.hostname and not parsed.username and not parsed.password:
            links.setdefault(url, label)

    sentences = report.get('sentences', [])
    title = work.get('title') or ''
    reported_mention = bool(PRODUCT.search(' '.join(sentences)))
    abstract_mention = bool(PRODUCT.search(abstract(work)))
    title_mention = bool(PRODUCT.search(title))
    indexed_mention = bool(softcite.get('products'))
    status = report.get('status')
    hold_reason = report.get('awaiting_reason') or report.get('hold_reason', '')
    if report.get('awaiting_at'):
        hints.append(f"Last automated hold: {report['awaiting_at'][:10]}. "
                     f"Recorded holds: {report['awaiting_count']}.")
    parsed, blocked = report.get('parsed', 0), report.get('blocked_or_failed', 0)
    unresolved = status in ('unverified', 'error') or bool(hold_reason)
    if status == 'unverified':
        if parsed:
            sources = 'source' if parsed == 1 else 'sources'
            hints.append(f'The verifier checked {parsed} full-text {sources}. Product use remains unconfirmed.')
        else:
            hints.append('Automated verification left product use unconfirmed.')
        if blocked:
            requests = 'request was' if blocked == 1 else 'requests were'
            issue = f'{blocked} full-text {requests} blocked or failed.'
            hints.append(issue)
            if report.get('parsed') == 0 and not hold_reason:
                hold_reason = issue
    elif status == 'error':
        hints.append('The verifier reported an error.')
        if report.get('error') and not hold_reason:
            hold_reason = 'Verification error · ' + report['error']
    elif hold_reason:
        hints.append('The verifier recorded a reason for holding this paper.')
    if reported_mention:
        hints.append('A saved passage mentions the product. Check the surrounding text for how it was used.')
    if CAPSULE_DOI.fullmatch(doi):
        link('Public capsule', doi)
    for url in report.get('capsule_urls', []):
        link('Public capsule', url)
    for url in report.get('supplementary_urls', []):
        link('Supplementary material', url)
    if 'Public capsule' in links.values():
        hints.append('Check the code and runtime environment in the linked public capsule for the product.')
    if 'Supplementary material' in links.values():
        hints.append('Check the linked supplementary material for evidence of product use.')
    for url in report.get('evidence_urls', []):
        link('Automated verification source', url)
    if indexed_mention:
        hints.append('Softcite product index · ' + softcite['products'])
    if abstract_mention:
        hints.append('The OpenAlex abstract mentions the product.')
    elif title_mention:
        hints.append('The paper title mentions the product.')
    if re.fullmatch(r'PMC[0-9]+', softcite.get('pmcid') or ''):
        link('PubMed Central full text', 'https://pmc.ncbi.nlm.nih.gov/articles/' + softcite['pmcid'] + '/')
    link('Open full text', (work.get('open_access') or {}).get('oa_url'))
    for location in [work.get('best_oa_location'), work.get('primary_location')]:
        if location:
            link('Full-text PDF', location.get('pdf_url'))
            if location.get('landing_page_url') != doi:
                link('Publisher page', location.get('landing_page_url'))
    supplement = any(label in ('Public capsule', 'Supplementary material') for label in links.values())
    direct = any(label in ('Open full text', 'Full-text PDF', 'PubMed Central full text', 'Automated verification source')
                 for label in links.values())
    material = direct or supplement
    product_clue = reported_mention or abstract_mention or indexed_mention or title_mention
    # Rank the records that need human interpretation and have a route to source material.
    if unresolved and material:
        tier = 6
    elif material and (attempted or reported_mention) and (product_clue or supplement):
        tier = 5
    elif unresolved or reported_mention:
        tier = 4
    elif attempted and (product_clue or material):
        tier = 3
    elif material and (product_clue or supplement):
        tier = 2
    elif attempted or product_clue or material:
        tier = 1
    else:
        tier = 0
    score = (100 * tier + 24 * reported_mention + 19 * supplement + 14 * direct
             + 9 * indexed_mention + 8 * abstract_mention + 3 * title_mention
             + 2 * bool(work.get('authorships') and work.get('type')) + 2 * bool(parsed))
    if attempted and not unresolved:
        if supplement:
            action = 'Check the supplement or public capsule for evidence of use.'
        elif direct and product_clue:
            action = 'Open the linked full text to check how the authors mention the product.'
        elif reported_mention or indexed_mention or abstract_mention or title_mention:
            action = 'Look for the recorded product name in the full text and read the surrounding passage.'
        elif direct:
            action = 'Check the linked full text for evidence of use.'
        else:
            action = 'Look for the paper or supporting material on the DOI landing page.'
        hints.insert(0, f'Still pending after the automated check on {attempted}. {action}')
    elif scheduled and not unresolved and not sentences:
        hints.append('The monthly checkpoint records when the DOI was scheduled for processing.')
    link('DOI landing page', doi)
    affiliations = []
    for author in work.get('authorships') or []:
        orgs = strings([i.get('display_name') for i in author.get('institutions') or []])
        if not orgs:
            orgs = strings(author.get('raw_affiliation_strings'))
        if orgs:
            name = (author.get('author') or {}).get('display_name')
            affiliations.append((name + ' · ' if name else '') + ', '.join(orgs))
    year = str(work.get('publication_date') or work.get('publication_year') or softcite.get('year') or '')[:4]
    paper = publication_metadata(work)
    return dict(doi=doi, country=country, checkpoint=checkpoint, title=title,
                year=int(year) if re.fullmatch('[0-9]{4}', year) else None, priority=score,
                affiliations=list(dict.fromkeys(affiliations)), links=[dict(label=v, url=k) for k, v in links.items()],
                sentences=sentences, hints=hints, hold_reason=hold_reason, paper=paper)


def daily_progress(directory, state, progress):
    if progress is None and directory.resolve() == ROOT.resolve():
        standard = Path(os.environ.get('COLLECT_PROGRESS_FILE') or ROOT.parent / '.cache/collection-progress.json')
        if standard.is_file():
            progress = standard
    if progress is not None:
        saved = json.loads(Path(progress).read_text(encoding='utf-8'))
        # refresh_csv restores the current daily queue from this private cache.
        return {**state, 'pending_verification': saved.get('pending_verification', state.get('pending_verification')),
                'verification_attempts': {**(state.get('verification_attempts') or {}),
                                          **(saved.get('verification_attempts') or {})}}
    return state


def prepare(directory, country, limit=30, works=(), reports=(), lookup_metadata=False, progress=None, existing_review_dois=()):
    if country not in SEARCH_COUNTRIES or not 1 <= limit <= 30:
        raise ValueError('Choose a supported country and 1–30 candidates per import.')
    published = {'https://doi.org/' + suffix for suffix in archive_dois(directory)}
    state = json.loads((directory / 'collection.json').read_text(encoding='utf-8'))
    controls = state.get('manual_review_controls') or {}
    pending, metadata, evidence, scheduled = {}, {}, {}, set()
    for path in sorted((directory / 'backfill' / country).glob('????-??.json')):
        scope = json.loads(path.read_text(encoding='utf-8'))
        if scope['country'] != country:
            raise ValueError(f'Country mismatch in {path}')
        for raw_doi, record in scope['pending_verification'].items():
            doi = canonical_doi(raw_doi)
            if doi and doi not in EXCLUDED_DOIS and not control(controls, doi):
                pending.setdefault(doi, country + '/' + path.name)
                if isinstance(record, dict):
                    add_report(evidence, doi, record)
                elif recorded_date(record):
                    scheduled.add(doi)
                history = scope.get('awaiting_history', {}).get(raw_doi) or {}
                reason = history.get('last_reason')
                if reason:
                    report = evidence.setdefault(doi, {})
                    stamp = history.get('last_recorded_at', '')
                    if stamp >= report.get('awaiting_at', ''):
                        report.update(awaiting_at=stamp, awaiting_reason=reason,
                                      awaiting_count=sum(history.get('reason_counts', {}).values()))
    daily = daily_progress(directory, state, progress)
    for raw_doi, work in (daily.get('pending_verification') or {}).items():
        doi = canonical_doi(raw_doi)
        if not doi or not isinstance(work, dict) or doi in EXCLUDED_DOIS or control(controls, doi):
            continue
        if work.get('doi') and canonical_doi(work['doi']) != doi:
            continue
        if country in educational_countries(work):
            pending.setdefault(doi, None)
            metadata[doi] = {**work, 'doi': doi}
    attempts = {}
    for raw_doi, when in (daily.get('verification_attempts') or {}).items():
        doi = canonical_doi(raw_doi)
        if doi in pending and (day := recorded_date(when)):
            attempts[doi] = day
    retired = published.intersection(pending.keys() | {canonical_doi(doi) for doi in existing_review_dois})
    for doi in retired:
        del pending[doi]
    for path in works:
        for work in work_records(path):
            doi = canonical_doi(work.get('doi'))
            if doi in pending and work_quality(work) > work_quality(metadata.get(doi, {})):
                metadata[doi] = work
    for path in reports:
        for report in work_records(path):
            doi = canonical_doi(report.get('doi'))
            if doi in pending:
                add_report(evidence, doi, report)
    for doi, report in evidence.items():
        if report.get('status') in ('confirmed', 'no_product_in_pmc_body'):
            pending.pop(doi, None)
    softcite = {}
    if (directory / 'softcite-candidates.csv').exists():
        with (directory / 'softcite-candidates.csv').open(encoding='utf-8-sig', newline='') as stream:
            for row in csv.DictReader(stream):
                doi = canonical_doi(row['doi'])
                if doi in pending:
                    softcite[doi] = row
    def ranked(dois):
        rows = [candidate(doi, country, pending[doi], metadata.get(doi, {}), evidence.get(doi, {}),
                          softcite.get(doi, {}), attempts.get(doi), doi in scheduled) for doi in dois]
        return sorted(rows, key=lambda row: (row['priority'], row['doi']), reverse=True)[:limit]

    rows = ranked(pending)
    if lookup_metadata and rows:
        selected = [row['doi'] for row in rows]
        found, warnings = lookup_dois(selected, [country])
        for doi, work in found.items():
            metadata[doi] = {**metadata.get(doi, {}), **work}
        if warnings:
            print('OpenAlex metadata lookup incomplete. Unresolved candidates remain in the import.')
        rows = ranked(selected)
    return rows, retired


def sql_value(value):
    if value is None:
        return 'NULL'
    if isinstance(value, int):
        return str(value)
    if not isinstance(value, str):
        value = json.dumps(value, ensure_ascii=False, separators=(',', ':'))
    return "'" + value.replace('\0', '').replace("'", "''") + "'"


def import_sql(rows, country, retired=()):
    quoted_country = sql_value(country)
    statements = []
    for row in rows:
        # Use the D1 importer in a single transaction. Stage exceptionally
        # long display fields as chunks to keep each SQL statement below 100 KB.
        values = [row[k] for k in ('doi', 'country', 'title', 'year', 'priority', 'affiliations', 'links',
                                    'sentences', 'hints', 'hold_reason', 'paper', 'checkpoint')]
        expressions = [sql_value(value) for value in values]
        if sum(len(s.encode('utf-8')) for s in expressions) > 85_000:
            statements.append('CREATE TABLE review_import_parts (field INTEGER, part INTEGER, value TEXT, PRIMARY KEY(field,part));')
            for index, value in enumerate(values):
                if len(expressions[index].encode('utf-8')) < 4000:
                    continue
                content = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(',', ':'))
                for part, start in enumerate(range(0, len(content), 10_000)):
                    statements.append(f'INSERT INTO review_import_parts VALUES ({index},{part},' +
                                      sql_value(content[start:start+10_000]) + ');')
                expressions[index] = f"(SELECT group_concat(value,'') FROM (SELECT value FROM review_import_parts WHERE field={index} ORDER BY part))"
        statements.append('INSERT INTO review_candidates (doi,country,title,year,priority,affiliations_json,'
                          'links_json,sentences_json,hints_json,hold_reason,paper_json,checkpoint) VALUES (' +
                          ','.join(expressions) + ') ON CONFLICT(doi) DO UPDATE SET '
                          "title=coalesce(nullif(excluded.title,''),title),year=coalesce(excluded.year,year),"
                          'priority=excluded.priority,paper_json=coalesce(excluded.paper_json,paper_json),'
                          "affiliations_json=coalesce(nullif(excluded.affiliations_json,'[]'),affiliations_json),"
                          'sentences_json=excluded.sentences_json,hints_json=excluded.hints_json,'
                          'hold_reason=excluded.hold_reason,links_json=excluded.links_json,'
                          'checkpoint=coalesce(checkpoint,excluded.checkpoint),available=1;')
        if any(expression.startswith('(SELECT') for expression in expressions):
            statements.append('DROP TABLE review_import_parts;')
        statements.append('INSERT INTO review_candidate_countries(country,doi,priority,available) VALUES (' +
                          ','.join(map(sql_value, (country, row['doi'], row['priority'], 1))) +
                          ') ON CONFLICT(country,doi) DO UPDATE SET priority=excluded.priority,available=1;')
    expire = f'UPDATE review_candidate_countries SET available=0 WHERE country={quoted_country}'
    if rows:
        expire += ' AND doi NOT IN (' + ','.join(sql_value(row['doi']) for row in rows) + ')'
    statements.append(expire + ';')
    retired = sorted(retired)
    for start in range(0, len(retired), 50):
        subset = ','.join(sql_value(doi) for doi in retired[start:start + 50])
        statements.append('UPDATE review_candidates SET available=0 WHERE doi IN (' + subset + ');')
    return '\n'.join(statements) + '\n'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--country', choices=sorted(SEARCH_COUNTRIES), default='JP')
    parser.add_argument('--limit', type=int, default=30)
    parser.add_argument('--data', type=Path, default=ROOT)
    parser.add_argument('--progress', type=Path, help='Saved daily COLLECT_PROGRESS_FILE; for repository data, an existing configured path or .cache/collection-progress.json is detected automatically')
    parser.add_argument('--works', type=Path, action='append', default=[], help='Saved OpenAlex work(s), list, JSONL or cache directory')
    parser.add_argument('--reports', type=Path, action='append', default=[],
                        help='Saved verification-stage JSONL or DOI reports with sentences, hold_reason, evidence_urls, supplementary_urls and capsule_urls; supply older records first')
    parser.add_argument('--lookup-metadata', action='store_true',
                        help='Fetch OpenAlex metadata only for the selected candidates (at most 30 DOI)')
    parser.add_argument('--output', type=Path, default=Path('.cache/review/candidates.sql'))
    parser.add_argument('--existing-review-dois', type=Path,
                        help='JSON array of DOI strings already in the Staff Review database')
    args = parser.parse_args()
    existing = json.loads(args.existing_review_dois.read_text(encoding='utf-8')) if args.existing_review_dois else []
    if not isinstance(existing, list) or any(not isinstance(doi, str) for doi in existing):
        parser.error('--existing-review-dois must contain a JSON array of DOI strings')
    rows, retired = prepare(args.data, args.country, args.limit, args.works, args.reports,
                            args.lookup_metadata, args.progress, existing)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(import_sql(rows, args.country, retired), encoding='utf-8')
    print(f'{args.country}: prepared {len(rows)} candidates, {sum(bool(r["title"]) for r in rows)} with titles.')


if __name__ == '__main__':
    main()
