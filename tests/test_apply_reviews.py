import json
import os
import sqlite3
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from blacklight import collector
from blacklight.review_controls import review_key
from blacklight.snapshot import SnapshotStore, read, write
from tools import apply_reviews, build_pages
from tools.backfill import remaining
from review.refill import refill


DOI = 'https://doi.org/10.1234/review-test'
QUOTE = 'We used MATLAB to fit the measured spectra.'
URL = 'https://example.org/paper/supplement'
SOURCE = {'doi': DOI, 'title': 'Review test paper', 'type': 'article', 'publication_date': '2022-06-03',
          'authorships': [{'author': {'display_name': 'Fixture Author'}, 'author_position': 'first',
                          'institutions': [{'type': 'education', 'country_code': 'JP', 'display_name': 'Test University'}]}]}


class ReviewPublicationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.data = self.root / 'preview'
        self.dbpath = self.root / 'review.sqlite'
        self.db = sqlite3.connect(self.dbpath)
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        for migration in sorted((apply_reviews.ROOT / 'review/migrations').glob('*.sql')):
            self.db.executescript(migration.read_text(encoding='utf-8'))
        self.db.execute("""INSERT INTO review_candidates(doi,country,paper_json,checkpoint)
                           VALUES(?,'JP',?,'JP/2022-06.json')""", (DOI, json.dumps(SOURCE)))
        self.db.commit()
        self.revision = 0
        self.checkpoint = self.data / 'backfill/JP/2022-06.json'

    def decide(self, verdict, quote=QUOTE):
        self.revision += 1
        self.db.execute("""INSERT INTO review_decisions
            (doi,revision,verdict,products_json,quote,source_url,memo,actor)
            VALUES (?,?,?,'["MATLAB"]',?,?,'PRIVATE REVIEW NOTE','operator@example.test')""",
            (DOI, self.revision, verdict, quote, URL))
        self.db.commit()

    def queue(self):
        self.db.execute("""INSERT INTO review_applications(doi,revision,state,requested_by)
                           VALUES(?,?,'queued','operator@example.test')""", (DOI, self.revision))
        self.db.commit()

    def apply(self):
        return apply_reviews.local(self.dbpath, self.data)

    def test_staff_metadata_replaces_missing_title_and_preserves_author_order(self):
        self.db.execute('UPDATE review_candidates SET paper_json=? WHERE doi=?',
                        (json.dumps(dict(SOURCE, title='')), DOI))
        self.decide('confirmed')
        self.db.execute('UPDATE review_decisions SET title=?,authors=? WHERE doi=?',
                        ('Capsule title', 'First Author\nSecond Author', DOI))
        self.queue()
        self.assertEqual(self.apply(), [[DOI, 1]])
        rows, _ = read(self.data)
        self.assertEqual(rows[0]['title'], 'Capsule title')
        self.assertEqual(rows[0]['authors'], ['First Author', 'Second Author'])

    def test_release_publication_and_replenishment_retry(self):
        self.decide('confirmed')
        self.db.execute("UPDATE review_decisions SET matlab_releases='R2021b' WHERE doi=?", (DOI,))
        self.queue()
        self.assertEqual(self.db.execute('SELECT count(*) FROM review_refill_requests').fetchone()[0], 0)
        self.assertEqual(self.apply(), [[DOI, 1]])
        rows, _ = read(self.data)
        self.assertEqual(rows[0]['matlab_releases'], ['R2021b'])
        self.assertEqual(rows[0]['quotes'], QUOTE)
        self.assertEqual(self.db.execute('SELECT count(*) FROM review_refill_requests').fetchone()[0], 1)
        replacement = DOI + '-replacement'
        self.checkpoint.parent.mkdir(parents=True, exist_ok=True)
        scope = dict(country='JP', start='2022-06-01', end='2022-06-30',
                     pending_verification={replacement: '2026-12-20'},
                     awaiting_history={replacement: {'last_reason': 'pdf_access_blocked',
                                                     'last_recorded_at': '2026-12-20T00:00:00Z'}})
        self.checkpoint.write_text(json.dumps(scope), encoding='utf-8')

        def query(sql, params=()):
            return self.db.execute(sql, params).fetchall()

        self.assertEqual(refill(query, self.data), 1)
        self.assertEqual(refill(query, self.data), 0)
        candidate = self.db.execute('SELECT doi, hold_reason, status FROM review_candidates WHERE replaces_doi=?',
                                    (DOI,)).fetchone()
        self.assertEqual(tuple(candidate), (replacement, 'pdf_access_blocked', 'pending'))
        self.db.commit()
        self.decide('confirmed', 'We used MATLAB to fit the spectra.')
        self.queue()
        self.apply()
        self.assertEqual(self.db.execute('SELECT count(*) FROM review_refill_requests').fetchone()[0], 1)

    def test_staging_snapshot_history_and_withdrawal(self):
        self.decide('confirmed')
        self.assertEqual(self.apply(), [])
        self.assertEqual(read(self.data)[0], [])
        self.queue()
        self.assertEqual(self.apply(), [[DOI, 1]])
        self.assertEqual(self.apply(), [])
        rows, state = read(self.data)
        row, = rows
        self.assertEqual((row['quotes'], row['products'], row['evidence_urls']), (QUOTE, ['MATLAB'], [URL]))
        self.assertEqual(row['universities'], ['Test University'])
        self.assertEqual(state['university_countries'], {'Test University': ['JP']})
        old_discovery = row['discovered_at']
        store = SnapshotStore(rows, state)
        contact = {'name': 'Fixture Author', 'email': 'author@example.test', 'source_url': URL}
        store.save_contacts([dict(row, corresponding_authors=[contact], quotes='automated text')],
                            datetime.now(timezone.utc))
        self.assertEqual(store.rows[DOI]['quotes'], QUOTE)
        self.assertEqual(store.rows[DOI]['corresponding_authors'], [contact])

        # A retried job sees the committed revision after a lost Pages acknowledgement.
        self.db.execute("UPDATE review_applications SET state='queued' WHERE doi=?", (DOI,))
        self.db.commit()
        digest = state['dataset_sha256']
        self.assertEqual(self.apply(), [[DOI, 1]])
        self.assertEqual(read(self.data)[1]['dataset_sha256'], digest)
        self.decide('confirmed', 'We fitted all traces using MATLAB.')
        self.queue()
        self.apply()
        row, = read(self.data)[0]
        self.assertEqual((row['quotes'], row['discovered_at']), ('We fitted all traces using MATLAB.', old_discovery))
        self.decide('rejected')
        self.queue()
        self.apply()
        rows, state = read(self.data)
        self.assertEqual(rows, [])
        self.assertEqual(state['manual_review_controls'][review_key(DOI)], {'state': 'withheld', 'revision': 3, 'owned': True})
        store = SnapshotStore(rows, state)
        self.assertEqual(store.save_papers([row], datetime.now(timezone.utc)), 0)
        self.assertEqual(store.rows, {})
        self.decide('deferred')
        self.queue()
        self.apply()
        self.assertIn(DOI, json.loads(self.checkpoint.read_bytes())['pending_verification'])
        history = self.db.execute('SELECT verdict, actor FROM review_decisions ORDER BY revision').fetchall()
        self.assertEqual([r['verdict'] for r in history], ['confirmed', 'confirmed', 'rejected', 'deferred'])
        self.assertTrue(all(r['actor'] == 'operator@example.test' for r in history))

    def test_invalid_evidence_and_eligibility_fail_without_publication(self):
        for paper, quote, reason in [(SOURCE, ' ', 'To confirm use'), (dict(SOURCE, type='editorial'), QUOTE, 'document type'),
                                     (dict(SOURCE, authorships=[]), QUOTE, 'educational institution'),
                                     (dict(SOURCE, is_retracted=True), QUOTE, 'retracted'),
                                     (dict(SOURCE, publication_date=''), QUOTE, 'publication date'),
                                     (dict(SOURCE, doi=DOI + '-other'), QUOTE, 'title and DOI'),
                                     (None, QUOTE, 'title and DOI')]:
            self.db.execute('UPDATE review_candidates SET paper_json=?', (json.dumps(paper) if paper else None,))
            self.decide('confirmed', quote)
            self.queue()
            self.assertEqual(self.apply(), [])
            record = self.db.execute('SELECT state,error FROM review_applications WHERE revision=?', (self.revision,)).fetchone()
            self.assertEqual(record['state'], 'failed')
            self.assertIn(reason, record['error'])
            self.assertEqual(read(self.data)[0], [])

    def test_independently_published_paper_is_preserved(self):
        self.apply()
        row = collector.verified_row(SOURCE, {}, [QUOTE], [URL], [])
        write(self.data, [row], {})
        self.decide('rejected')
        self.queue()
        self.assertEqual(self.apply(), [])
        self.assertEqual(len(read(self.data)[0]), 1)

    def test_replayed_request_cannot_acknowledge_a_different_snapshot(self):
        self.decide('confirmed', QUOTE + '\r\nSecond line.')
        self.queue()
        self.apply()
        rows, state = read(self.data)
        self.assertEqual(rows[0]['quotes'], QUOTE + '\nSecond line.')
        self.db.execute("UPDATE review_applications SET state='queued'")
        self.db.commit()
        self.assertEqual(self.apply(), [[DOI, 1]])
        rows[0]['quotes'] = 'Different evidence'
        write(self.data, rows, state)
        self.db.execute("UPDATE review_applications SET state='queued'")
        self.db.commit()
        self.assertEqual(self.apply(), [])
        self.assertEqual(self.db.execute('SELECT state FROM review_applications').fetchone()[0], 'failed')

    def test_held_doi_stays_in_checkpoint_without_backfill_reverification(self):
        self.decide('deferred')
        self.queue()
        self.apply()
        rows, state = read(self.data)
        scope = json.loads(self.checkpoint.read_bytes())
        scope.update(pending_searches=[], pending_pmc_pages=[])
        store = SnapshotStore(rows, state)
        with patch.dict(os.environ, {'COLLECT_CACHE_DIR': str(self.root / 'cache')}), \
             patch.object(collector, 'lookup_dois', side_effect=AssertionError('held DOI was requeued')), \
             patch.object(collector, 'verify', side_effect=AssertionError('held DOI was selected')):
            report = collector.collect(store, countries_override=['JP'], period=scope)
        self.assertEqual(report['scheduled'], 0)
        self.assertIn(DOI, scope['pending_verification'])
        self.assertEqual(remaining(scope, state['manual_review_controls'])['pending_dois'], 0)

    def test_pages_omits_operational_records(self):
        self.decide('deferred')
        self.queue()
        self.apply()
        rows, state = read(self.data)
        state.update(verification_attempts={DOI: 'today'}, pending_verification={DOI: SOURCE}, latest_dois=[DOI],
                     university_countries={'PRIVATE INSTITUTION': ['JP']},
                     softcite={'awaiting_review': [DOI]}, collection={'completed_at': '2025-01-01', 'errors': [DOI],
                     'candidates': [SOURCE], 'countries': ['JP', DOI]})
        with patch.object(build_pages, 'read', return_value=(rows, state)):
            output = build_pages.build(self.root / 'site')
        for path in (output / 'data').rglob('*.json'):
            payload = path.read_text(encoding='utf-8')
            self.assertNotIn(DOI, payload, path)
            self.assertNotIn('manual_review_controls', payload, path)
            self.assertNotIn('PRIVATE REVIEW NOTE', payload, path)
            self.assertNotIn('PRIVATE INSTITUTION', payload, path)
        write(self.data, rows, state)
        artifact = self.root / 'artifact'
        build_pages.package_snapshot(self.data, artifact)
        archived, manifest = read(artifact)
        self.assertEqual(archived, rows)
        self.assertEqual(set(manifest), {'dataset_sha256', 'snapshot_files'})
        self.assertEqual({p.name for p in artifact.iterdir()}, {'papers.csv', 'collection.json'})

    def test_preview_refuses_production_snapshot(self):
        with self.assertRaisesRegex(ValueError, 'separate directory'):
            apply_reviews.local(self.dbpath, apply_reviews.ROOT / 'data')


if __name__ == '__main__':
    unittest.main()
