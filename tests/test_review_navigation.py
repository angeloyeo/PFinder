import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tools import build_pages, refresh_github


class ReviewNavigationTests(unittest.TestCase):
    def test_footer_uses_the_configured_review_host_or_explicit_preview(self):
        public = 'https://staff.example.org/review/'
        local = 'http://127.0.0.1:8793/local-login'
        with tempfile.TemporaryDirectory() as temp, \
             patch.object(build_pages, 'read', return_value=([], {'dataset_sha256': 'test'})), \
             patch.object(build_pages, 'faq_coverage', return_value=None), \
             patch.object(build_pages, 'topic_archive', return_value={'fields': [], 'catalog': {}, 'papers': []}):
            for index, (configured, preview, expected) in enumerate([('', None, ''), (public, None, public), (public, local, local)]):
                with self.subTest(configured=configured, preview=preview), patch.dict(os.environ, PFINDER_REVIEW_URL=configured):
                    output = build_pages.build(Path(temp, str(index)), local_review_url=preview)
                    html = (output / 'index.html').read_text('utf-8')
                    metadata = json.loads((output / 'data/metadata.json').read_text('utf-8'))
                    self.assertEqual(metadata.get('review_url', ''), expected)
                    if expected:
                        footer = html.split('<footer>')[1].split('</footer>')[0]
                        self.assertIn(f'<a id="staff-review" href="{expected}">Staff review</a>', footer)
                    else:
                        self.assertNotIn('id="staff-review"', html)

    def test_only_valid_review_destinations_can_be_rendered(self):
        for url in ('/review/', 'javascript:alert(1)', 'http://staff.example.org/', 'https://localhost/',
                    'https://127.0.0.1/review/', 'https://[::1]/review/', 'https://a.localhost/',
                    'https://user:secret@staff.example.org/', 'https://staff.example.org/?token=x',
                    'https://staff.example.org/#identity', 'https://staff.example.org:bad/'):
            with self.subTest(url=url), patch.dict(os.environ, PFINDER_REVIEW_URL=url):
                with self.assertRaises(ValueError):
                    build_pages.staff_review_url()
        for url in ('https://staff.example.org/', 'http://lan.example.org/', 'http://name@127.0.0.1/login'):
            with self.subTest(local=url), self.assertRaises(ValueError):
                build_pages.staff_review_url(url)

    def test_variable_only_changes_trigger_pages_deployment(self):
        public = 'https://staff.example.org/review/'
        with tempfile.TemporaryDirectory() as temp, \
             patch.object(refresh_github, 'read', return_value=([], {'dataset_sha256': 'data'})), \
             patch.object(refresh_github, 'git', return_value='revision'):
            for index, (previous, desired, expected) in enumerate([('', public, True), (public, '', True), (public, public, False)]):
                target = Path(temp, str(index))
                metadata = {'source_revision': 'revision', 'dataset_sha256': 'data', 'review_url': previous}
                response = io.BytesIO(json.dumps({'metadata': metadata}).encode())
                env = dict(GITHUB_OUTPUT=str(target), PFINDER_REVIEW_URL=desired, PAGES_URL='https://example.org',
                           REFRESH_SOFTCITE='false', REFRESH_DATA='false')
                with self.subTest(previous=previous, desired=desired), patch.dict(os.environ, env), \
                     patch('urllib.request.urlopen', return_value=response):
                    refresh_github.main()
                self.assertIn('needs_deploy=' + str(expected).lower(), target.read_text())
