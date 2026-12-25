"""Offline regressions using minimal OpenAlex fields and representative markup."""
import json
import os
import tempfile
import unittest
from datetime import datetime, timezone
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

from blacklight import collector, discovery
from blacklight.snapshot import SnapshotStore

SPRINGER = '10.1007/s10916-026-02342-z'
IBPSA = '10.26868/30805880.2026.450'
CAPSULE = '10.24433/co.7636709.v1'
MDPI = '10.3390/bdcc10110378'


def work(doi, date, kind='article'):
    return dict(doi='https://doi.org/' + doi, title='Fixture', publication_date=date, type=kind,
                authorships=[{'institutions': [dict(type='education', country_code='JP', display_name='University')]}])


class DiscoveryRegression(unittest.TestCase):
    def test_daily_resume_splits_month_then_week_and_retries_unavailable_text(self):
        paper = work(MDPI, '2026-11-05')
        store = SnapshotStore([], {})
        def request(url, **kwargs):
            params = parse_qs(urlparse(url).query)
            crowded = params['search'] == ['MATLAB'] and 'from_publication_date:2026-11-01' in params['filter'][0]
            return {'body': json.dumps({'meta': {'count': 600 if crowded else 0},
                                        'results': [paper] if crowded else []})}
        with tempfile.TemporaryDirectory() as cache, patch.dict(os.environ, {
                'COLLECT_CACHE_DIR': cache, 'COLLECT_PUBLICATION_START': '2026-11-01',
                'COLLECT_REFRESH_CONTACTS': '0', 'COLLECT_DAILY_BACKFILL': 'true'}, clear=True), \
                patch.object(collector.legacy, 'request', side_effect=request), \
                patch.object(collector, 'discover', return_value=({}, {}, [])), \
                patch.object(collector.legacy, 'epmc_lookup', return_value=({}, [])), \
                patch.object(collector, 'verify', return_value=None) as verify:
            collector.collect(store, datetime(2026, 11, 30, tzinfo=timezone.utc), ['JP'])
            self.assertIn(('2026-11-01', '2026-11-07', 'JP', 'MATLAB', 1), store.state['pending_searches'])
            report = collector.collect(store, datetime(2026, 12, 1, tzinfo=timezone.utc), ['JP'])
            self.assertIn(('2026-11-05', '2026-11-05', 'JP', 'MATLAB', 1), store.state['pending_searches'])
            self.assertEqual(report['awaiting_reverification'], 1)
            self.assertEqual(verify.call_count, 2)

    def test_pmc_cursor_waits_for_successful_affiliation_lookup(self):
        rows = {'resultList': {'result': [{'doi': MDPI}] * 100}, 'nextCursorMark': 'second'}
        for response, expected in [({'body': '{}'}, '*'), ({'body': '{"results":[]}'}, 'second')]:
            pending = []
            with patch.object(discovery, 'fetch', return_value=rows), \
                    patch.object(collector.legacy, 'request', return_value=response):
                discovery.discover('2026-01-01', '2026-01-31', ['JP'], set(), set(), pending=pending, cursor='*')
            self.assertEqual(pending[0][-1], expected)

    def test_november_selection_and_mdpi_body(self):
        papers = [work(IBPSA, '2026-11-16', 'conference-paper'),
                  work(CAPSULE, '2026-11-05', 'software'), work(MDPI, '2026-11-05')]
        papers.append(dict(papers[-1], doi=' DOI: ' + MDPI.upper()))
        html = ('<div class="html-p">' + 'Methods and experiments. ' * 110 +
                '</div><div class="html-p">Hardware configuration and software development environment: '
                '<strong>MATLAB</strong> R2025b.</div><h2>References</h2>'
                '<div class="html-p">We used Simulink for this simulation. ' + 'x' * 80 + '</div>')
        def request(url, **kwargs):
            if 'api.openalex.org' in url:
                params = parse_qs(urlparse(url).query)
                self.assertIn('type:article|conference-paper|software', params['filter'][0])
                return {'body': json.dumps({'results': papers})}
            if url.startswith('https://api.datacite.org/'):
                return {'body': json.dumps({'data': {'attributes': {
                    'descriptions': [{'description': 'The artifact contains MATLAB source code.'}]
                }}})}
            if url.endswith(IBPSA):
                return {'body': '<html>sgcaptcha</html>', 'url': url}
            return {'body': html, 'url': url}

        store = SnapshotStore([], {})
        with tempfile.TemporaryDirectory() as cache, patch.dict(os.environ, {
                'COLLECT_CACHE_DIR': cache, 'COLLECT_PUBLICATION_START': '2026-11-01',
                'COLLECT_DAILY_BACKFILL': 'false'}, clear=True), \
                patch.object(collector.legacy, 'request', side_effect=request), \
                patch.object(collector.legacy, 'epmc_lookup', return_value=({}, [])), \
                patch.object(collector, 'log_stage') as log:
            report = collector.collect(store, datetime(2026, 11, 30, tzinfo=timezone.utc), ['JP'])
        self.assertEqual(report['candidates'], 3)
        self.assertEqual(set(store.state['verification_attempts']),
                         {'https://doi.org/' + doi for doi in (MDPI, IBPSA, CAPSULE)})
        self.assertTrue(any(c.kwargs.get('status') == 'unverified' and c.kwargs['doi'].endswith(IBPSA)
                            for c in log.call_args_list))
        rows = {row['doi'].removeprefix('https://doi.org/'): row for row in store.load_papers()}
        self.assertEqual(set(rows), {MDPI, CAPSULE})
        self.assertEqual(rows[MDPI]['products'], ['MATLAB'])
        self.assertEqual(rows[CAPSULE]['products'], ['MATLAB'])
        self.assertEqual(rows[CAPSULE]['source'], 'Code Ocean capsule evidence')

    def test_linked_capsule_file_evidence(self):
        from blacklight.code_ocean import evidence

        url = 'https://codeocean.com/capsule/8257071/tree/v1'
        markup = ''.join(f'<a href="/capsule/8257071/blob/v1/code/{name}">{name}</a>'
                         for name in ('model.slx', 'analysis.mlx', 'data.mat', 'script.m'))
        self.assertEqual(evidence(lambda _: {'body': markup}, html=f'<a href="{url}">Code</a>'), [
            ('Code Ocean public files: Simulink file code/model.slx', url),
            ('Code Ocean public files: MATLAB file code/analysis.mlx', url),
        ])

    def test_europe_pmc_discovery_and_body_fallback(self):
        paper = work(SPRINGER, '2026-01-29')
        results = {'resultList': {'result': [{'doi': SPRINGER.upper()}, {'doi': paper['doi']}]}, 'hitCount': 2}
        with patch.object(discovery, 'fetch', return_value=results) as fetch, \
                patch.object(discovery, 'search_index', return_value=[]), \
                patch.object(collector.legacy, 'request', return_value={'body': json.dumps({'results': [paper]})}) as lookup:
            works, _, _ = discovery.discover('2026-01-01', '2026-01-31', ['JP'], set(), set())
        self.assertIn('AFF:"Japan"', fetch.call_args.args[1]['query'])
        self.assertEqual(parse_qs(urlparse(lookup.call_args.args[0]).query)['filter'][0].count(SPRINGER), 1)
        self.assertEqual(works[paper['doi']]['discovery_sources'], ['Europe PMC'])
        meta = {'pmcid': 'PMC12855435', 'isOpenAccess': 'Y'}
        for mention, expected in [('The framework was implemented using MATLAB AppDesigner.', 'confirmed'),
                                  ('', 'no_product_in_pmc_body'), ('MATLAB', 'unverified')]:
            xml = ('<article><body><p>' + 'Background. ' * 220 + mention + '</p></body>'
                   '<back><p>We used MATLAB software. ' + 'x' * 90 + '</p></back></article>')
            def request(url):
                return {'url': url, 'body': xml if url.endswith('fullTextXML') else 'Access Denied'}
            with patch.object(collector.legacy, 'request', side_effect=request), patch.object(collector, 'log_stage') as log:
                row = collector.verify(paper, meta)
            self.assertEqual(log.call_args.kwargs['status'], expected)
            self.assertEqual(bool(row), expected == 'confirmed')

    def test_temporary_and_daily_rate_limits(self):
        from urllib.error import HTTPError
        from blacklight import legacy_monitor
        url = 'https://api.openalex.org/works?search=MATLAB'
        for delay, calls in [('1', 2), ('68000', 1)]:
            limit = HTTPError(url, 429, 'Too Many Requests', {'Retry-After': delay}, None)
            with patch.object(legacy_monitor.urllib.request, 'urlopen', side_effect=limit) as fetch, \
                    patch.object(legacy_monitor.time, 'sleep') as sleep:
                self.assertIn('429', legacy_monitor.request(url, cache=False)['error'])
                self.assertEqual(fetch.call_count, calls)
                self.assertEqual(sleep.call_count, calls - 1)

    def test_one_broken_document_preserves_independent_evidence(self):
        papers = [work(IBPSA, '2026-11-16', 'conference-paper'), work(MDPI, '2026-11-05')]

        def verifier(paper, meta):
            if paper['doi'].endswith(IBPSA):
                raise ValueError('Malformed document')
            return dict(doi=paper['doi'], quotes='Analysis was performed using MATLAB.')

        for subset, expected in [(papers, 1), (papers[:1], 0)]:
            store = SnapshotStore([], {})
            with tempfile.TemporaryDirectory() as cache, patch.dict(os.environ, {
                    'COLLECT_CACHE_DIR': cache, 'COLLECT_PUBLICATION_START': '2026-11-01',
                    'COLLECT_REFRESH_CONTACTS': '0'}, clear=True), \
                    patch.object(collector.legacy, 'request', return_value={'body': json.dumps({'results': subset})}), \
                    patch.object(collector.legacy, 'epmc_lookup', return_value=({}, [])), \
                    patch.object(collector, 'verify', side_effect=verifier):
                report = collector.collect(store, datetime(2026, 11, 30, tzinfo=timezone.utc), ['JP'])
            self.assertEqual(report['verification_failures'], 1)
            self.assertEqual(len(store.load_papers()), expected)
            self.assertEqual(bool(report['errors']), expected == 0)
            self.assertEqual(bool(report['warnings']), expected == 1)
