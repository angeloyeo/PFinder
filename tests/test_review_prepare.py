import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from blacklight.review_controls import review_key
from review.prepare import import_sql, prepare


class CandidatePreparation(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.data = Path(temp.name)
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.execute('PRAGMA foreign_keys=ON')
        for migration in sorted((Path(__file__).resolve().parents[1] / 'review/migrations').glob('*.sql')):
            self.db.executescript(migration.read_text(encoding='utf-8'))
        archived = self.doi('archived')
        (self.data / 'papers.csv').write_text('doi\n', encoding='utf-8')
        (self.data / 'papers-002.csv').write_text('doi\n' + archived + '\n', encoding='utf-8')
        self.write('collection.json', {
            'snapshot_files': ['papers.csv', 'papers-002.csv'],
            'manual_review_controls': {review_key(self.doi('decided')): {'state': 'withheld'}},
        })
        self.scope('JP', '2024-01', ['DOI: 10.1234/A', archived.upper(), self.doi('b'), self.doi('decided'), 'invalid'])
        self.scope('JP', '2024-02', [self.doi('a'), self.doi('c')])

    @staticmethod
    def doi(suffix):
        return 'https://doi.org/10.1234/' + suffix

    def write(self, filename, data):
        path = self.data / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
        return path

    def scope(self, country, month, keys):
        self.write(f'backfill/{country}/{month}.json', {'country': country,
                   'pending_verification': dict.fromkeys(keys, '2026-10-01')})

    def test_offline_priority_unknowns_and_provenance(self):
        reports = self.write('reports.json', [{
            'doi': self.doi('a'), 'sentences': ["MATLAB's role was unclear."],
            'hold_reason': '초록만 확인 가능', 'supplementary_urls': ['https://example.org/other-material'],
        }])
        work = {'doi': self.doi('a'), 'title': '측정 방법', 'publication_date': '2024-01-20', 'type': 'article',
                'is_retracted': True, 'authorships': [{'author': {'display_name': 'Kim'},
                'institutions': [{'display_name': 'University A', 'type': 'education', 'country_code': 'JP'}]}],
                'open_access': {'oa_url': 'https://example.org/article'}}
        works = self.write('works.json', {'results': [work, {'doi': self.doi('outside'), 'title': 'Not pending'}]})
        (self.data / 'softcite-candidates.csv').write_text('doi,products,year,pmcid\n10.1234/b,matlab,2024,PMC123\n',encoding='utf-8')
        with patch('review.prepare.lookup_dois', side_effect=AssertionError):
            rows, retired = prepare(self.data, 'JP', works=[works], reports=[reports])
        self.assertEqual([row['doi'] for row in rows], [self.doi(x) for x in 'abc'])
        self.assertEqual(retired, {self.doi('archived')})
        a, b, c = rows
        self.assertEqual((a['checkpoint'], a['year'], a['affiliations']), ('JP/2024-01.json', 2024, ['Kim · University A']))
        self.assertEqual(a['sentences'], ["MATLAB's role was unclear."])
        self.assertEqual(a['hold_reason'], '초록만 확인 가능')
        self.assertTrue(a['paper']['is_retracted'])
        self.assertEqual(a['title'], '측정 방법')
        self.assertEqual([link['label'] for link in a['links']], ['Supplementary material', 'Open full text', 'DOI landing page'])
        self.assertIn('Softcite', b['hints'][0])
        self.assertFalse(b['sentences'] or b['hold_reason'])
        self.assertFalse(c['year'] or c['title'] or c['affiliations'] or c['paper'] or c['hold_reason'])
        self.assertEqual(c['hints'], ['The monthly checkpoint records when the DOI was scheduled for processing.'])

    def test_verification_traces_and_attempts_rank_human_checkable_sources(self):
        names = ('trace','prior','blocked','title','error','confirmed','negative','scheduled','never')
        self.scope('JP', '2024-03', [self.doi(name) for name in names])
        path = self.data / 'backfill/JP/2024-03.json'
        monthly = json.loads(path.read_text())
        monthly['pending_verification'][self.doi('never')] = ''
        self.write('backfill/JP/2024-03.json', monthly)
        manifest = json.loads((self.data / 'collection.json').read_text())
        self.write('collection.json', {**manifest, 'verification_attempts': {
            self.doi('prior'):'2025-06-19T12:22:00+09:00'}})
        progress = self.write('progress.json', {'verification_attempts': {self.doi('other'):'2025-07-02'}})
        works = self.write('works.json', [{'doi':self.doi(k), 'title':'MATLAB', 'open_access':{'oa_url':'https://example.org/paper.pdf'}}
                                         for k in ('prior','title')])
        reports = [
            {'doi':self.doi('trace'), 'stage':'verification', 'status':'unverified', 'parsed':2,'blocked_or_failed':1},
            {'doi':self.doi('trace'), 'sentences':['We compared MATLAB with the prior implementation.'],
             'supplementary_urls':['https://example.org/supplement']},
            {'doi':self.doi('trace'), 'stage':'selection', 'status':'confirmed','hold_reason':'irrelevant'},
            {'doi':self.doi('blocked'), 'stage':'verification','status':'unverified','parsed':0,'blocked_or_failed':3},
            {'doi':self.doi('error'), 'stage':'verification','status':'error','error':'TimeoutError'},
            {'doi':self.doi('confirmed'), 'stage':'verification','status':'confirmed'},
            {'doi':self.doi('negative'), 'stage':'verification','status':'no_product_in_pmc_body'},
        ]
        report = self.data / 'trace.jsonl'
        report.write_text('\n'.join(map(json.dumps,reports)), encoding='utf-8')
        rows, _ = prepare(self.data,'JP',works=[works],reports=[report],progress=progress)
        by = {r['doi'].rsplit('/',1)[1]: r for r in rows}
        self.assertNotIn('confirmed',by)
        self.assertNotIn('negative',by)
        self.assertGreater(by['trace']['priority'],by['prior']['priority'])
        self.assertGreater(by['prior']['priority'],by['blocked']['priority'])
        self.assertGreater(by['blocked']['priority'],by['title']['priority'])
        self.assertGreater(by['title']['priority'],by['scheduled']['priority'])
        self.assertIn('2 full-text sources',by['trace']['hints'][0])
        self.assertIn('MATLAB',by['trace']['sentences'][0])
        self.assertFalse(by['trace']['hold_reason'])  # A failed request cannot explain two successfully parsed texts.
        self.assertIn('3 full-text requests',by['blocked']['hold_reason'])
        self.assertIn('TimeoutError',by['error']['hold_reason'])
        self.assertIn('2025-06-19',by['prior']['hints'][0])
        self.assertFalse(by['prior']['hold_reason'] or by['prior']['sentences'])
        self.assertFalse(any('Still pending after the automated check' in x for x in by['scheduled']['hints'] + by['title']['hints']))
        self.assertFalse(by['never']['hints'])

    def test_small_lookup_cannot_discover_or_remove_candidates(self):
        self.scope('JP', '2024-03', [self.doi(str(i)) for i in range(100)])
        baseline, _ = prepare(self.data, 'JP')
        doi = baseline[-1]['doi']
        work = {'doi': doi, 'title': 'Studies with Simulink', 'publication_date':'2024-01-12'}
        with patch('review.prepare.lookup_dois', return_value=({doi: work}, ['partial results'])) as lookup:
            rows, _ = prepare(self.data, 'JP', lookup_metadata=True)
        lookup.assert_called_once_with([r['doi'] for r in baseline], ['JP'])
        self.assertEqual(len(rows), 30)
        self.assertEqual({r['doi'] for r in rows}, {r['doi'] for r in baseline})
        self.assertEqual(rows[0]['title'], work['title'])
        with self.assertRaises(ValueError):
            prepare(self.data, 'JP', limit=31)

    def test_daily_progress_merges_by_canonical_doi_and_educational_country(self):
        def work(suffix, country='JP', kind='education'):
            return {'doi': self.doi(suffix), 'title': suffix.upper(), 'publication_date': '2024-01-20',
                    'type': 'article', 'authorships': [{'institutions': [
                        {'type': kind, 'country_code': country, 'display_name': 'Institution'}]}]}

        manifest = json.loads((self.data / 'collection.json').read_text())
        self.write('collection.json', {**manifest, 'pending_verification': {self.doi('stale'):work('stale')}})
        progress = self.write('daily-progress.json', {'pending_verification': {
            'DOI: 10.1234/A':work('a'), self.doi('daily'):work('daily'), self.doi('archived'):work('archived'),
            self.doi('decided'):work('decided'), self.doi('other'):work('other', 'US'),
            self.doi('company'):work('company', kind='company')}})
        with patch('review.prepare.lookup_dois', side_effect=AssertionError):
            rows, retired = prepare(self.data, 'JP', progress=progress)
        by_doi = {r['doi']: r for r in rows}
        self.assertEqual(len(rows), len(by_doi))
        self.assertEqual(set(by_doi), {self.doi(k) for k in ('a','b','c','daily')})
        self.assertEqual((by_doi[self.doi('a')]['checkpoint'], by_doi[self.doi('a')]['title']), ('JP/2024-01.json','A'))
        self.assertIsNone(by_doi[self.doi('daily')]['checkpoint'])
        self.assertEqual(retired, {self.doi('archived')})

    def test_refresh_preserves_shared_review_and_expires_stale_membership(self):
        self.scope('US', '2024-01', [self.doi('a')])
        rows, retired = prepare(self.data, 'JP')
        self.db.executescript(import_sql(rows, 'JP', retired))
        doi = self.doi('a')
        legacy_links = json.dumps([{'label': 'DOI 페이지', 'url': doi}])
        self.db.execute('UPDATE review_candidates SET links_json=?, hints_json=? WHERE doi=?',
                        (legacy_links, json.dumps(['월별 체크포인트에 처리 예약 시각이 남아 있습니다.']), doi))
        self.db.execute("""INSERT INTO review_decisions
            (doi,revision,verdict,products_json,quote,source_url,memo,actor)
            VALUES(?,1,'deferred','[]','','','private','operator')""", [doi])
        for country in ('US', 'JP'):
            rows, retired = prepare(self.data, country)
            self.db.executescript(import_sql(rows, country, retired))
        row = self.db.execute('SELECT revision,status FROM review_candidates WHERE doi=?', [doi]).fetchone()
        self.assertEqual(row, (1,'deferred'))
        links, hints = self.db.execute('SELECT links_json,hints_json FROM review_candidates WHERE doi=?', [doi]).fetchone()
        self.assertEqual(json.loads(links), [{'label':'DOI landing page','url':doi}])
        self.assertEqual(json.loads(hints), ['The monthly checkpoint records when the DOI was scheduled for processing.'])
        self.db.executescript(import_sql([], 'JP'))
        memberships = self.db.execute('SELECT country,status,available FROM review_candidate_countries WHERE doi=? ORDER BY country', [doi]).fetchall()
        self.assertEqual(memberships, [('JP','deferred',0),('US','deferred',1)])
        self.assertEqual(self.db.execute('SELECT memo FROM review_decisions').fetchone(), ('private',))
        self.db.executescript(import_sql([], 'JP', {doi}))
        self.assertEqual(self.db.execute('SELECT sum(available) FROM review_candidate_countries WHERE doi=?', [doi]).fetchone(), (0,))

    def test_large_saved_material_is_importable_and_exact(self):
        rows, _ = prepare(self.data, 'JP', 1)
        rows[0]['affiliations'] = ["O'Neil 연구기관 " * 12000]
        sql = import_sql(rows, 'JP')
        self.assertLess(max(len(line.encode()) for line in sql.splitlines()), 100_000)
        self.db.executescript(sql)
        saved = self.db.execute('SELECT affiliations_json FROM review_candidates').fetchone()[0]
        self.assertEqual(json.loads(saved), rows[0]['affiliations'])
