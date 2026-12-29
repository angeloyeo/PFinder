import json
import unittest

from blacklight.jstage_review import add_registrars, candidates


class JStageReviewTest(unittest.TestCase):
    def test_keeps_unknown_dois_and_combines_keyword_matches(self):
        def article(doi, year):
            return f"""<entry><doi>{doi}</doi><title>Study</title>
                <id>https://www.jstage.jst.go.jp/article/test</id>
                <pubyear>{year}</pubyear></entry>"""

        feed = (
            '<feed><result><status>0</status></result>'
            + article('10.1234/new', 2026)
            + article('10.1234/archived', 2026)
            + article('10.1234/older', 2025)
            + '</feed>'
        ).encode()
        rows = candidates(2026, {'https://doi.org/10.1234/archived'}, lambda _: feed)
        self.assertEqual([row['doi'] for row in rows], ['https://doi.org/10.1234/new'])
        self.assertEqual(rows[0]['keywords'], ['MATLAB', 'Simulink'])
        self.assertEqual(rows[0]['review_status'], 'pending')

        def registrars(url):
            self.assertEqual(url, 'https://doi.org/ra/10.1234/new')
            return json.dumps([{'DOI': '10.1234/NEW', 'RA': 'JaLC'}]).encode()

        add_registrars(rows, registrars)
        self.assertEqual(rows[0]['registration_agency'], 'JaLC')
