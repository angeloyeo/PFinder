import os
import tempfile
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from blacklight import collector
from blacklight.snapshot import SnapshotStore


class QueueOnlyTests(unittest.TestCase):
    def test_checks_new_candidate_first_without_searching(self):
        def work(number):
            doi = f'https://doi.org/10.1234/{number}'
            return dict(doi=doi, title='Example', publication_date='2026-01-01',
                        authorships=[{'institutions': [{'country_code': 'JP', 'type': 'education',
                                                        'display_name': 'University'}]}])
        old, new = work(1), work(2)
        store = SnapshotStore([], {
            'pending_verification': {p['doi']: p for p in (old, new)},
            'verification_attempts': {old['doi']: '2026-02-01'},
            'pending_searches': [['2026-01-01', '2026-01-31', 'JP', 'MATLAB']],
        })
        env = {'COLLECT_QUEUE_ONLY': 'true', 'COLLECT_VERIFY_LIMIT': '1'}
        with tempfile.TemporaryDirectory() as cache, patch.dict(os.environ, dict(env, COLLECT_CACHE_DIR=cache)), \
                patch.object(collector.legacy, 'request', side_effect=AssertionError('Unexpected search')), \
                patch.object(collector, 'discover', side_effect=AssertionError('Unexpected discovery')), \
                patch.object(collector.legacy, 'epmc_lookup', return_value=({}, [])), \
                patch.object(collector, 'verify', return_value=None) as verify:
            report = collector.collect(store, datetime(2026, 12, 23, tzinfo=timezone.utc), ['JP'])
        self.assertEqual(verify.call_args.args[0]['doi'], new['doi'])
        self.assertEqual(report['searches'], 0)
        self.assertEqual(report['awaiting_first_verification'], 0)
        self.assertEqual(report['awaiting_reverification'], 2)
        self.assertEqual(report['pending_searches'], 1)
