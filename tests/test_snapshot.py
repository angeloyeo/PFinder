import json
import tempfile
import unittest
from pathlib import Path

from blacklight.refresh_csv import refresh
from blacklight.snapshot import ROOT, encode, read, write
from tools.build_pages import build


class SnapshotTests(unittest.TestCase):
    def test_embedded_line_breaks_match_git_line_endings(self):
        row = dict(self.rows[0], quotes=self.rows[0]['quotes'] + '\r\nSecond paragraph\rThird paragraph')
        self.assertNotIn(b'\r', encode([row]))
        write(self.directory, [row], self.state)
        rows, state = read(self.directory)
        self.assertIn('\nSecond paragraph\nThird paragraph', rows[0]['quotes'])

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        self.rows, self.state = read()
        write(self.directory, self.rows, self.state)

    def tearDown(self):
        self.temp.cleanup()

    def test_csv_roundtrip_and_manifest_hash(self):
        rows, state = read(self.directory)
        self.assertEqual(encode(rows), encode(self.rows))
        (self.directory / 'papers.csv').write_bytes(encode(rows) + b'corrupt')
        with self.assertRaises((ValueError, TypeError)):
            read(self.directory)

    def test_no_change_does_not_rewrite_snapshot(self):
        before = {p.name: p.read_bytes() for p in self.directory.iterdir()}
        self.assertFalse(refresh(self.directory, lambda store: {'errors': []}))
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.directory.iterdir()})

    def test_primary_failure_preserves_existing_papers(self):
        before = (self.directory / 'papers.csv').read_bytes()
        with self.assertRaises(RuntimeError):
            refresh(self.directory, lambda store: {'errors': ['OpenAlex search failed']})
        self.assertEqual(before, (self.directory / 'papers.csv').read_bytes())

    def test_verified_papers_survive_optional_metadata_failure(self):
        from datetime import datetime, timezone
        def collect(store):
            store.save_papers([dict(self.rows[0], doi='https://doi.org/10.1234/test-paper')], datetime.now(timezone.utc))
            return {'errors': ['Europe PMC metadata lookup partially failed']}
        self.assertTrue(refresh(self.directory, collect))
        rows, state = read(self.directory)
        self.assertEqual(len(rows), len(self.rows) + 1)
        self.assertEqual(state['collection']['errors'], [])
        self.assertTrue(state['collection']['warnings'])

    def test_static_site_keeps_subpath_assets_and_snapshot(self):
        site = build(self.directory / 'site')
        html = (site / 'index.html').read_text(encoding='utf-8')
        self.assertNotIn('src="/static/', html)
        import hashlib
        version = hashlib.sha256((ROOT.parent / 'static/app.js').read_bytes()).hexdigest()[:16]
        self.assertIn('static/app.js?v=' + version, html)
        self.assertIn('github.com/angeloyeo/PFinder/issues/new', html)
        dataset = json.loads((site / 'data/papers.json').read_text(encoding='utf-8'))
        self.assertEqual(len(dataset['papers']), len(self.rows))
        self.assertEqual(len(dataset['metadata']['fields']), 20)
        self.assertTrue(dataset['metadata']['alerts_available'])
        self.assertIn('static/filters.js?v=', html)
        self.assertIn('id="rss-dialog"', html)
        self.assertEqual(dataset['metadata']['dataset_sha256'], self.state['dataset_sha256'])

    def test_configured_rss_service_is_exposed_to_page(self):
        from unittest.mock import patch
        original = Path.read_text
        def configured(path, *args, **kwargs):
            if path.name == 'site-config.json':
                return '{"rss_url":"https://pfinder-rss.example.workers.dev"}'
            return original(path, *args, **kwargs)
        with patch.object(Path, 'read_text', configured):
            site = build(self.directory / 'rss-site')
        dataset = json.loads((site / 'data/papers.json').read_text(encoding='utf-8'))
        self.assertTrue(dataset['metadata']['alerts_available'])
        self.assertEqual(dataset['metadata']['rss_url'], 'https://pfinder-rss.example.workers.dev')

    def test_stale_refresh_never_pushes(self):
        import os
        from unittest.mock import patch
        from tools import refresh_github
        with patch.dict(os.environ, {'REFRESH_DATA': 'true'}), \
             patch.object(refresh_github, 'refresh', return_value=True), \
             patch.object(refresh_github, 'git', side_effect=['old', 'new']) as git:
            with self.assertRaisesRegex(RuntimeError, 'main changed'):
                refresh_github.main()
            self.assertEqual(git.call_count, 2)


class SplitSnapshotTests(unittest.TestCase):
    def test_new_paper_rolls_over_and_all_parts_are_verified(self):
        from unittest.mock import patch

        first = dict(doi='https://doi.org/10.1234/first', title='First',
                     publication_date='2021-01-01', quotes='We used MATLAB.',
                     discovered_at='2026-12-01T00:00:00Z')
        second = dict(first, doi='https://doi.org/10.1234/second',
                      discovered_at='2026-12-02T00:00:00Z')
        limit = max(len(encode([first])), len(encode([second])))
        with tempfile.TemporaryDirectory() as folder, patch('blacklight.snapshot.MAX_CSV_BYTES', limit):
            directory = Path(folder)
            write(directory, [first], {})
            original = (directory / 'papers.csv').read_bytes()
            write(directory, [second, first], {})
            self.assertEqual((directory / 'papers.csv').read_bytes(), original)
            rows, state = read(directory, normalize=False)
            self.assertEqual(state['snapshot_files'], ['papers.csv', 'papers-002.csv'])
            self.assertEqual([row['doi'] for row in rows], [first['doi'], second['doi']])
            (directory / 'papers-002.csv').write_bytes(encode([first]))
            with self.assertRaises(ValueError):
                read(directory, normalize=False)
