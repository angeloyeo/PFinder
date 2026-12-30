import json
import os
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from blacklight import collector, refresh_csv
from blacklight.snapshot import read, write
from tools import backfill, backfill_queue, build_pages


DOI = 'https://doi.org/10.3390/app12126077'
PUBLISHER = 'https://www.mdpi.com/2076-3417/12/12/6077'
USAGE = ('Moreover, since UAM mainly pertain to urban areas where a vertiport may be installed in a limited '
         'space, vertiport components were laid out according to the actual space, and the capacity of each '
         'layout was compared using the MATLAB program.')


def sejong_work():
    return dict(id='https://openalex.org/W4282967064', doi=DOI, publication_date='2022-06-15', type='article',
                title='Design Criteria and Accommodating Capacity Analysis of Vertiports for Urban Air Mobility '
                      'and Its Application at Gimpo Airport in Korea',
                authorships=[dict(author={'display_name': 'Byeongseon Ahn'}, author_position='first',
                                  institutions=[dict(type='education', country_code='KR', display_name='Sejong University')])],
                locations=[{'landing_page_url': PUBLISHER}])


class HistoricalResumeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.data = self.root / 'data'
        self.data.mkdir()
        write(self.data, [], {})
        self.checkpoint = self.data / 'backfill/KR/2022-06.json'
        self.paper = sejong_work()
        self.env = patch.dict(os.environ, {
            'COLLECT_CACHE_DIR': temp.name, 'BACKFILL_LABEL': '2022-04', 'COLLECT_COUNTRIES': 'KR',
            'COLLECT_PUBLICATION_START': '2022-06-01', 'COLLECT_PUBLICATION_END': '2022-06-30',
            'COLLECT_VERIFY_LIMIT': '2', 'COLLECT_REFRESH_CONTACTS': '0', 'GITHUB_OUTPUT': ''})
        self.env.start()
        self.addCleanup(self.env.stop)

    def run_pass(self, number, request, discover=None):
        downloads = self.root / str(number)
        with patch.object(collector.legacy, 'request', side_effect=request), \
             patch.object(collector.legacy, 'epmc_lookup', return_value=({}, [])), \
             patch.object(collector, 'discover', side_effect=discover or (lambda *a, **k: ({}, {}, []))):
            complete = backfill.collect_period(downloads / 'quarter', source=self.data)
        report = backfill.merge(downloads, self.data, expected=[{'label': '2022-04'}])
        self.assertEqual(complete, not bool(report['warnings']))
        return complete, json.loads(self.checkpoint.read_text(encoding='utf-8'))

    def test_gimpo_from_keyword_search_to_published_search(self):
        queries = []
        def request(url, **kwargs):
            if url == PUBLISHER:
                body = '<p>' + 'Airport layout background. ' * 110 + '</p><div class="html-p">' + USAGE + '</div>'
                return {'url': url, 'body': body}
            query = parse_qs(urlsplit(url).query)
            queries.append(query)
            self.assertNotIn(DOI.split('doi.org/')[1], url)
            filters = query['filter'][0].split(',')
            expected = ['authorships.countries:kr', 'from_publication_date:2022-06-01',
                        'to_publication_date:2022-06-30', 'type:article|conference-paper|software']
            works = [self.paper] if filters == expected and query['search'] == ['MATLAB'] else []
            return {'body': json.dumps({'results': works, 'meta': {'count': len(works)}})}

        complete, scope = self.run_pass(1, request)
        self.assertTrue(complete)
        self.assertEqual({q['search'][0] for q in queries}, {'MATLAB', 'Simulink'})
        self.assertEqual(backfill.remaining(scope), dict(search_pages=0, pending_dois=0))
        with patch.object(build_pages, 'read', return_value=read(self.data)):
            out = build_pages.build(self.root / 'site')
        # Query the built archive using the filter implementation shipped to Pages.
        script = """
            const fs = require('node:fs');
            require(process.argv[1]);
            const {papers} = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
            const matches = PFinderFilters.matching(papers, {query:'Gimpo Airport', countries:['KR'],
                account:'Sejong University', product:'MATLAB', from:'2022-06-01', to:'2022-06-30'});
            process.stdout.write(JSON.stringify(matches));
        """
        result = subprocess.check_output(['node', '-e', script, str(out / 'static/filters.js'),
                                          str(out / 'data/papers.json')], text=True, encoding='utf-8')
        row, = json.loads(result)
        self.assertEqual((row['doi'], row['evidence_urls']), (DOI, [PUBLISHER]))
        self.assertIn('the capacity of each layout was compared using the MATLAB program.', row['quotes'])
        self.assertIn(row['quotes'], USAGE)

    def test_zero_row_pass_persists_page_cursor_and_doi_then_resumes_only_pending_work(self):
        def request(url, **kwargs):
            if not url.startswith('https://api.openalex.org/works?'):
                return {'url': url, 'body': '', 'error': 'Unavailable'}
            query = parse_qs(urlsplit(url).query)
            if query['search'] == ['Simulink']:
                return {'body': '', 'error': 'Temporary failure'}
            return {'body': json.dumps({'results': [self.paper]})}

        def supplementary(*args, pending, cursor):
            self.assertIsNone(cursor)
            pending.append(('2022-06-01', '2022-06-30', ('KR',), 'page-two'))
            return {}, {}, []

        complete, state = self.run_pass(1, request, supplementary)
        self.assertFalse(complete)
        self.assertEqual(read(self.data)[0], [])
        self.assertEqual([job[3:] for job in state['pending_searches']], [['Simulink', 1]])
        self.assertEqual(state['pending_pmc_pages'], ['page-two'])
        self.assertEqual(set(state['pending_verification']), {DOI})
        self.assertEqual(read(self.data)[1]['collection']['pending_reasons'], {'full_text_request_failed': 1})
        first_record = state['awaiting_history'][DOI]
        self.assertEqual(first_record['reason_counts'], {'full_text_request_failed': 1})

        def resume(url, **kwargs):
            if url == PUBLISHER:
                return {'url': url, 'body': '<p>' + 'Description. ' * 220 + '</p><p>' + USAGE + '</p>'}
            query = parse_qs(urlsplit(url).query)
            if 'search' in query:
                self.assertEqual(query['search'], ['Simulink'])
                return {'body': '{"results":[]}'}
            self.assertIn('doi:10.3390/app12126077', query['filter'][0])
            return {'body': json.dumps({'results': [self.paper]})}
        def final_page(*args, pending, cursor):
            self.assertEqual(cursor, 'page-two')
            return {}, {}, []
        eligible_at = datetime.fromisoformat(state['pending_verification'][DOI]) + timedelta(hours=24)
        with patch.object(backfill, 'utcnow', return_value=eligible_at - timedelta(seconds=1)):
            _, state = self.run_pass(2, resume, final_page)
        self.assertEqual(state['pending_searches'], [])
        self.assertEqual(state['pending_pmc_pages'], [])
        self.assertIn(DOI, state['pending_verification'])
        self.assertEqual(state['awaiting_history'][DOI], first_record)
        with patch.object(backfill, 'utcnow', return_value=eligible_at):
            complete, state = self.run_pass(3, resume)
        self.assertTrue(complete)
        self.assertFalse(any(backfill.remaining(state).values()))
        self.assertNotIn(DOI, state['awaiting_history'])
        self.assertEqual([r['doi'] for r in read(self.data)[0]], [DOI])
        self.run_pass(4, lambda *a, **k: self.fail('Completed month was replayed'))

    def test_verification_cap_and_metadata_outage_do_not_drop_a_doi(self):
        second = dict(self.paper, doi='https://doi.org/10.3390/example')
        def page(url, **kwargs):
            return {'body': json.dumps({'results': [self.paper, second]})}
        with patch.dict(os.environ, {'COLLECT_VERIFY_LIMIT': '1'}), \
             patch.object(collector, 'verify', return_value=None):
            complete, state = self.run_pass(1, page)
        self.assertFalse(complete)
        self.assertEqual(set(state['pending_verification']), {DOI, second['doi']})
        self.assertEqual(sum(not tried for tried in state['pending_verification'].values()), 1)
        with patch.object(collector, 'verify', side_effect=AssertionError('No resolved metadata')):
            complete, state = self.run_pass(2, lambda *a, **k: {'body': '', 'error': 'Unavailable'})
        self.assertTrue(complete)  # Both unresolved DOIs are deferred.
        batch = read(self.data)[1]['collection']
        self.assertEqual(batch['backfill_batches'][0]['status'], 'deferred')
        self.assertEqual(batch['pending_reasons'], {'metadata_lookup_failed': 1})
        self.assertEqual(set(state['pending_verification']), {DOI, second['doi']})

    def test_other_country_assignment_defers_lookup_in_dispatch_and_worker(self):
        now = datetime(2022, 7, 1, tzinfo=timezone.utc)
        scope = backfill.month_state('2022-06-01', '2022-06-30', 'KR')
        scope.update(pending_searches=[], pending_pmc_pages=[], pending_verification={DOI: ''})
        self.checkpoint.parent.mkdir(parents=True)
        self.checkpoint.write_text(json.dumps(scope))
        other = self.data / 'backfill/AU/2022-06.json'
        other.parent.mkdir()
        other.write_text(json.dumps(dict(scope, country='AU', pending_verification={DOI: now.isoformat()})))
        history = backfill.backfill_history(self.data, {})
        with patch.object(backfill_queue, 'START', now.date().replace(month=6)), patch.object(backfill, 'utcnow', return_value=now):
            counts = backfill_queue.outstanding(self.data, 'KR', now.date() - timedelta(days=1),
                                                set(), history=history, now=now)
            self.assertEqual(counts, dict(months=0, searches=0, dois=0, deferred=1))
            with patch.object(backfill, 'collect', side_effect=AssertionError('No work is due')):
                _, retained = self.run_pass(1, lambda *a, **k: self.fail('Unexpected request'))
        self.assertEqual(retained, scope)

    def test_progress_cache_keeps_newest_attempt_from_each_source(self):
        older = '2022-06-01'
        newer = '2022-06-02T00:00:00+00:00'
        write(self.data, [], {'verification_attempts': {DOI: newer, 'snapshot': older, 'both': older}})
        progress = self.root / 'progress.json'
        progress.write_text(json.dumps({'verification_attempts': {DOI: older, 'cache': older, 'both': newer}}))
        with patch.dict(os.environ, {'COLLECT_PROGRESS_FILE': str(progress)}):
            refresh_csv.refresh(self.data, lambda store: {'errors': []})
        self.assertEqual(json.loads(progress.read_bytes())['verification_attempts'],
                         {DOI: newer, 'snapshot': older, 'cache': older, 'both': newer})

    def test_queue_keeps_a_deferred_position_after_dispatching_a_later_country(self):
        now = datetime(2022, 6, 30, tzinfo=timezone.utc)
        scope = backfill.month_state('2022-06-01', '2022-06-30', 'KR')
        scope.update(pending_searches=[], pending_pmc_pages=[], pending_verification={DOI: now.isoformat()})
        self.checkpoint.parent.mkdir(parents=True)
        self.checkpoint.write_text(json.dumps(scope))
        seen = {'workflow_runs': []}
        with patch.object(backfill_queue, 'START', now.date().replace(day=1)), \
             patch.object(backfill_queue, 'END', now.date()), patch.object(backfill_queue, 'PLAN', ('KR', 'AU')), \
             patch.object(backfill_queue, 'active_run', return_value=None), \
             patch.object(backfill_queue, 'api', return_value=seen), \
             patch.object(backfill_queue, 'published_steps', return_value={'Run python tools/verify_pages.py': 'success'}), \
             patch.object(backfill_queue.subprocess, 'run') as dispatch:
            backfill_queue.advance(now, self.data)
            self.assertIn('countries=AU', dispatch.call_args.args[0])
            seen['workflow_runs'].append({'id': 2, 'display_title': 'Backfill queue 2 AU'})
            backfill_queue.advance(now + timedelta(hours=24), self.data)
            self.assertIn('queue_item=1', dispatch.call_args.args[0])
            self.assertIn('countries=KR', dispatch.call_args.args[0])

    def test_abstract_mention_does_not_publish_or_retire_an_unavailable_body(self):
        html = '<div class="hlFld-Abstract"><p>' + USAGE + '</p></div><p>' + 'Landing page. ' * 230 + '</p>'
        with patch.object(collector.legacy, 'request', return_value={'url': PUBLISHER, 'body': html}):
            self.assertIsNone(collector.verify(self.paper, {}))
        self.assertNotIn('_complete_negative', self.paper)
        self.assertEqual(self.paper['_pending_reason'], 'text_without_evidence')

    def test_verifier_exception_keeps_checkpoint_and_reports_failed_job(self):
        with patch.object(collector, 'verify', side_effect=RuntimeError('parse failure')):
            ok, state = self.run_pass(1, lambda *a, **k: {'body': json.dumps({'results': [self.paper]})})
        self.assertFalse(ok)
        self.assertIn(DOI, state['pending_verification'])
        batch = read(self.data)[1]['collection']
        self.assertEqual(batch['backfill_batches'][0]['status'], 'failed')
        self.assertEqual(batch['pending_reasons'], {'verification_error': 1})

    def test_repeated_unresolved_assignments_retain_reason_counts_and_times(self):
        checkpoint = backfill.month_state('2022-06-01', '2022-06-30', 'KR')
        checkpoint.pop('awaiting_history')  # Checkpoint created before diagnostics.
        checkpoint.update(pending_searches=[], pending_pmc_pages=[], pending_verification={DOI: ''})
        self.checkpoint.parent.mkdir(parents=True)
        self.checkpoint.write_text(json.dumps(checkpoint))
        now = datetime(2022, 7, 1, tzinfo=timezone.utc)
        def no_match(url, **kwargs):
            return {'body': '{"results":[]}'}
        with patch.object(backfill, 'utcnow', return_value=now):
            self.run_pass(1, no_match)
        with patch.object(backfill, 'utcnow', return_value=now + timedelta(days=1)):
            self.run_pass(2, no_match)
        with patch.object(backfill, 'utcnow', return_value=now + timedelta(days=2)):
            _, scope = self.run_pass(3, lambda *a, **k: {'body': ''})
        record = scope['awaiting_history'][DOI]
        self.assertEqual(record['reason_counts'], {'metadata_not_returned': 2, 'metadata_lookup_failed': 1})
        self.assertEqual(record['first_recorded_at'], now.isoformat())
        self.assertEqual(record['last_recorded_at'], (now + timedelta(days=2)).isoformat())
        self.assertEqual(record['last_reason'], 'metadata_lookup_failed')
        backfill.merge(self.root / '3', self.data, expected=[{'label': '2022-04'}])
        self.assertEqual(json.loads(self.checkpoint.read_bytes())['awaiting_history'][DOI], record)
        expanded = backfill.month_state('2022-06-01', '2022-06-30', 'KR', dict(scope, end='2022-06-29'))
        self.assertEqual(expanded['awaiting_history'], scope['awaiting_history'])

    def test_split_month_resumes_children_after_zero_confirmations(self):
        def crowded(url, **kwargs):
            params = parse_qs(urlsplit(url).query)
            total = 720 if params['search'] == ['MATLAB'] else 0
            return {'body': json.dumps({'results': [], 'meta': {'count': total}})}
        complete, state = self.run_pass(1, crowded)
        self.assertFalse(complete)
        pages = state['pending_searches']
        self.assertEqual(len(pages), 5)
        self.assertEqual((pages[0][0], pages[-1][1]), ('2022-06-01', '2022-06-30'))
        def empty_child(url, **kwargs):
            params = parse_qs(urlsplit(url).query)
            self.assertEqual(params['search'], ['MATLAB'])
            self.assertFalse('from_publication_date:2022-06-01,to_publication_date:2022-06-30' in params['filter'][0])
            return {'body': '{"results":[],"meta":{"count":0}}'}
        complete, state = self.run_pass(2, empty_child)
        self.assertTrue(complete)
        self.assertEqual(state['pending_searches'], [])

    def test_expanding_an_open_month_preserves_dois_and_searches_the_new_window(self):
        old = backfill.month_state('2022-06-01', '2022-06-15', 'KR')
        old.update(pending_searches=[], pending_pmc_pages=[], pending_verification={DOI: ''})
        new = backfill.month_state('2022-06-01', '2022-06-30', 'KR', old)
        self.assertEqual(new['pending_verification'], {DOI: ''})
        self.assertEqual(new['pending_pmc_pages'], [None])
        self.assertEqual({job[1] for job in new['pending_searches']}, {'2022-06-30'})

    def test_stale_artifact_cannot_overwrite_newer_progress(self):
        self.run_pass(1, lambda *a, **k: {'body': '{"results":[]}'})
        before = (self.data / 'papers.csv').read_bytes()
        state = json.loads(self.checkpoint.read_text(encoding='utf-8'))
        state['pending_verification'][DOI] = ''
        self.checkpoint.write_text(json.dumps(state), encoding='utf-8')
        with self.assertRaisesRegex(RuntimeError, 'changed concurrently'):
            backfill.merge(self.root / '1', self.data, expected=[{'label': '2022-04'}])
        self.assertEqual((self.data / 'papers.csv').read_bytes(), before)
        self.assertEqual(json.loads(self.checkpoint.read_text(encoding='utf-8')), state)
