import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from blacklight.collector import publication_windows, balanced_candidates
from blacklight.refresh_csv import refresh
from blacklight.snapshot import read, write
from blacklight.taxonomy import FIELDS


class BackfillTests(unittest.TestCase):
    def test_fixed_start_and_expanded_monthly_window(self):
        from datetime import datetime, timezone
        from blacklight.collector import publication_start
        with patch.dict(os.environ, {'COLLECT_PUBLICATION_START': '2021-01-01'}):
            self.assertEqual(publication_start(datetime(2026, 12, 16, tzinfo=timezone.utc)), '2021-01-01')
        windows, _ = publication_windows('2021-01-01', '2026-12-16', 0, 120)
        self.assertEqual(sorted(windows)[0], ('2021-01-01', '2021-01-31'))
        self.assertEqual(len(windows), 72)

    def test_expanded_start_resets_old_backfill_cursor(self):
        from datetime import datetime, timezone
        from blacklight.collector import collect
        from blacklight.snapshot import SnapshotStore
        state = {'backfill_cursor': 12, 'backfill_publication_start': '2024-12-16'}
        with tempfile.TemporaryDirectory() as temp, \
             patch.dict(os.environ, {'COLLECT_CACHE_DIR': temp, 'COLLECT_PUBLICATION_START': '2021-01-01'}), \
             patch('blacklight.collector.legacy.request', return_value={'body': '{"results": []}'}), \
             patch('blacklight.collector.legacy.epmc_lookup', return_value=({}, [])), \
             patch('blacklight.collector.refresh_contacts', return_value=0):
            store = SnapshotStore([], state)
            report = collect(store, datetime(2026, 12, 16, tzinfo=timezone.utc), ['US'])
        self.assertEqual(report['searched_windows'][1], ('2021-01-01', '2021-01-31'))
        self.assertEqual(store.state['backfill_publication_start'], '2021-01-01')

    def test_partial_search_failure_preserves_successful_collection(self):
        from datetime import datetime, timezone
        from blacklight.collector import collect
        from blacklight.snapshot import SnapshotStore
        def request(url, **kwargs):
            return {'error': 'unavailable'} if 'countries%3Ade' in url else {'body': '{"results": []}'}
        with tempfile.TemporaryDirectory() as temp, \
             patch.dict(os.environ, {'COLLECT_CACHE_DIR': temp, 'COLLECT_LOOKBACK_DAYS': '1', 'COLLECT_PUBLICATION_START': '2026-12-15', 'COLLECT_MAX_PAGES': '1'}), \
             patch('blacklight.collector.legacy.request', side_effect=request), \
             patch('blacklight.collector.legacy.epmc_lookup', return_value=({}, [])), \
             patch('blacklight.collector.refresh_contacts', return_value=0):
            report = collect(SnapshotStore([], {}), datetime(2026, 12, 16, tzinfo=timezone.utc), ['CN', 'DE'])
        self.assertEqual(report['searches'], 2)
        self.assertEqual(report['errors'], [])
        self.assertEqual(len(report['warnings']), 2)
        self.assertFalse(report['coverage_complete'])

    def test_daily_search_prioritizes_countries_and_retries_failed_month(self):
        from datetime import datetime, timezone
        from blacklight.collector import collect
        from blacklight.snapshot import SnapshotStore

        def request(url, **kwargs):
            if 'countries%3Ajp' in url and '2021-01-01' in url:
                return {'error': 'unavailable'}
            return {'body': '{"results": []}'}

        env = {'COLLECT_DAILY_BACKFILL': 'true', 'COLLECT_PUBLICATION_START': '2021-01-01',
               'COLLECT_REFRESH_CONTACTS': '0'}
        store = SnapshotStore([], {})
        now = datetime(2026, 12, 16, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as temp, \
             patch.dict(os.environ, env | {'COLLECT_CACHE_DIR': temp}), \
             patch('blacklight.collector.legacy.request', side_effect=request), \
             patch('blacklight.collector.discover', return_value=({}, {'Crossref': 2}, [])) as discover, \
             patch('blacklight.collector.legacy.epmc_lookup', return_value=({}, [])):
            reports = [collect(store, now, ['DE', 'US', 'JP', 'KR']) for _ in range(6)]
        self.assertEqual(discover.call_args_list[0].args[:3], ('2022-01-01', '2022-01-31', ['KR']))
        self.assertEqual(reports[0]['supplementary_searches'], {'Crossref': 4})
        self.assertEqual([r['historical_country'] for r in reports], ['KR', 'JP', 'US', 'DE', 'KR', 'JP'])
        self.assertEqual(reports[0]['searched_windows'][1][0], '2022-01-01')
        self.assertEqual(reports[4]['searched_windows'][1][0], '2022-02-01')
        self.assertEqual(reports[5]['searched_windows'][1][0], '2021-01-01')

    def test_full_backfill_covers_every_day(self):
        from datetime import date, timedelta
        windows, _ = publication_windows('2024-12-16', '2026-12-16', 3, 24)
        ordered = sorted(windows)
        self.assertEqual(ordered[0][0], '2024-12-16')
        self.assertEqual(ordered[-1][1], '2026-12-16')
        for previous, following in zip(ordered, ordered[1:]):
            self.assertEqual(date.fromisoformat(previous[1]) + timedelta(days=1), date.fromisoformat(following[0]))

    def test_candidate_limit_is_shared_across_months(self):
        papers = [dict(doi=str(i), publication_date=day, authorships=[{'institutions': [{'type': 'education', 'country_code': 'DE'}]}], area=area) for i, (day, area) in enumerate([('2024-12-20', 'Aerospace & Defense'), ('2024-12-21', 'Other'), ('2025-06-20', 'Other')])]
        with patch('blacklight.collector.legacy.classify', side_effect=lambda p: [p['area']]):
            selected = balanced_candidates(papers, {}, 2)
        self.assertIn(papers[2], selected)

    def test_month_windows_rotate_and_clip(self):
        windows, cursor = publication_windows('2024-12-16', '2026-12-16')
        self.assertEqual(windows, [('2026-11-16', '2026-12-16'), ('2024-12-16', '2024-12-31'), ('2025-01-01', '2025-01-31'), ('2025-02-01', '2025-02-28')])
        later, _ = publication_windows('2024-12-16', '2026-12-16', cursor)
        self.assertEqual(later[1], ('2025-03-01', '2025-03-31'))
        self.assertEqual(FIELDS, sorted(FIELDS, key=str.casefold))

    def test_candidates_include_old_and_aerospace_groups(self):
        papers = [dict(doi=str(i), publication_date=day, authorships=[{'institutions': [{'type': 'education', 'country_code': 'US'}]}], area=area) for i, (day, area) in enumerate([('2026-12-01', 'Other'), ('2026-12-02', 'Other'), ('2024-12-20', 'Aerospace & Defense')])]
        with patch('blacklight.collector.legacy.classify', side_effect=lambda p: [p['area']]):
            selected = balanced_candidates(papers, {}, 2)
        self.assertIn(papers[2], selected)

    def test_progress_saved_without_csv_change_and_preserved_on_failure(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            rows, state = read()
            write(directory, rows, state)
            checkpoint = directory / 'progress.json'
            def collector(store):
                store.set_state('backfill_cursor', 3)
                return {'errors': []}
            with patch.dict(os.environ, {'COLLECT_PROGRESS_FILE': str(checkpoint)}):
                self.assertFalse(refresh(directory, collector))
                self.assertEqual(json.loads(checkpoint.read_text())['backfill_cursor'], 3)
                before = checkpoint.read_bytes()
                with self.assertRaises(RuntimeError):
                    refresh(directory, lambda store: {'errors': ['search failed']})
                self.assertEqual(checkpoint.read_bytes(), before)
