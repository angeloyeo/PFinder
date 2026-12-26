import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from blacklight.snapshot import LISTS, read, write
from blacklight.taxonomy import FIELDS
from blacklight.topic_triage import OPENALEX_FIELDS, SUBFIELD_FIELDS, TOPIC_FIELDS, field_evidence
from tools.refresh_openalex_topics import refresh


class TopicTriageTests(unittest.TestCase):
    def test_daily_refresh_commits_topic_updates_even_without_new_papers(self):
        from tools import refresh_github
        with tempfile.TemporaryDirectory() as temp, \
             patch.dict(os.environ, {'REFRESH_DATA': 'true', 'GITHUB_OUTPUT': str(Path(temp) / 'output')}), \
             patch.object(refresh_github, 'refresh', return_value=False), \
             patch.object(refresh_github, 'refresh_topics', return_value=True) as triage, \
             patch.object(refresh_github, 'git', return_value='revision') as git, \
             patch.object(refresh_github, 'read', return_value=([], {'dataset_sha256': 'digest'})), \
             patch('urllib.request.urlopen', side_effect=OSError):
            refresh_github.main()
        triage.assert_called_once_with()
        git.assert_any_call('add', '--', ':(glob)data/papers*.csv*', 'data/collection.json', 'data/research-topic-annotations.jsonl')

    def test_crosswalk_uses_known_fields_and_prefers_specific_topics(self):
        labels = {field for fields in TOPIC_FIELDS.values() for field in fields}
        self.assertFalse((labels | set(SUBFIELD_FIELDS.values()) | set(OPENALEX_FIELDS.values())) - set(FIELDS))
        catalog = {'T10801': ['Synthetic Aperture Radar', '', 'Engineering', 'Aerospace Engineering'],
                   'other': ['Unmapped', '', 'Engineering', 'Mechanical Engineering']}
        self.assertEqual(field_evidence(['T10801', 'T10801', 'other', 'missing'], catalog), {'Radar': ['T10801']})

    def test_backlog_new_work_late_tags_and_idempotence(self):
        def paper(number, fields=()):
            return {**{key: [] for key in LISTS}, 'doi': f'https://doi.org/10.1000/{number}',
                    'publication_date': '2025-04-12', 'title': 'An example study', 'quotes': 'We used Simulink.',
                    'products': ['Simulink'], 'fields': list(fields)}

        known, waiting, unmapped = paper(1, ['Automotive']), paper(2), paper(3)
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            cache = directory / 'cache'
            write(directory, [known, waiting, unmapped], {})
            supported = ['T10223', 'Microgrid Control and Optimization', 'Physical Sciences', 'Engineering',
                         'Control and Systems Engineering', 0.9]
            other = ['T00000', 'Regional Geology', 'Physical Sciences', 'Earth and Planetary Sciences', 'Geology', 0.9]
            records = {known['doi']: [supported], waiting['doi']: [], unmapped['doi']: [other]}

            def fetch(dois, existing, path, recheck):
                for doi in dois | recheck:
                    if doi in records:
                        existing[doi] = {'topics': records[doi], 'abstract': False, 'matches': {}}
                return (dois | recheck) & records.keys()

            with patch('tools.refresh_openalex_topics.enrich', side_effect=fetch) as lookup:
                self.assertTrue(refresh(directory=directory, cache_dir=cache))
                rows, state = read(directory)
                self.assertEqual([r['fields'] for r in rows], [['Automotive'], [], []])
                new = paper(4)
                write(directory, [*rows, new], state)
                records[waiting['doi']] = records[new['doi']] = [supported]
                self.assertTrue(refresh(directory=directory, cache_dir=cache))
                self.assertEqual(lookup.call_args.args[0], {waiting['doi'], new['doi']})
                self.assertEqual(lookup.call_args.args[3], {unmapped['doi']})
                expected = ['Control Systems', 'Energy & Power']
                self.assertEqual([r['fields'] for r in read(directory)[0]], [['Automotive'], expected, [], expected])
                with (directory / 'research-topic-annotations.jsonl').open(encoding='utf8') as stream:
                    next(stream)
                    annotations = dict(map(json.loads, stream))
                self.assertEqual(annotations[waiting['doi']][3], {field: ['T10223'] for field in expected})
                self.assertFalse(refresh(directory=directory, cache_dir=cache))
                records[unmapped['doi']] = [other, supported]
                self.assertTrue(refresh(directory=directory, cache_dir=cache))
                self.assertEqual(read(directory)[0][2]['fields'], expected)
