"""Synthetic, manually labelled evidence fixtures; no publisher or API access."""
import unittest
from unittest.mock import patch
from blacklight import collector
from test_discovery_regression import work


class EvidenceQuality(unittest.TestCase):
    def test_labelled_clauses(self):
        cases = [
            ('All simulations were performed in MATLAB R2026a.', True),
            ('We used Simulink.', True),
            ('Data were processed using MATLAB.', True),
            ('The numerical code was implemented in MATLAB and validated with Simulink.', True),
            ('Hardware configuration and software development environment: MATLAB R2025b.', True),
            ('The experiments were conducted with MATLAB software.', True),
            ('MATLAB software was not used in this study.', False),
            ('The implementation uses Python, not MATLAB software.', False),
            ('The model was simulated without MATLAB.', False),
            ('Previous studies used MATLAB software, while our experiments use Python.', False),
            ('Smith et al. implemented the method using MATLAB.', False),
            ('The method could be implemented using MATLAB.', False),
            ('MATLAB was used in previous work.', False),
            ('The Python implementation is compatible with MATLAB.', False),
            ('We used MATLAB as described in previous work.', True),
            ('MATLAB is popular numerical software.', False),
            ('References: 1. MATLAB software doi:10.1234/example.', False),
        ]
        confusion = dict(tp=0, fp=0, tn=0, fn=0)
        for clause, expected in cases:
            with self.subTest(clause=clause):
                actual = bool(collector.evidence_blocks([clause]))
                confusion[('t' if actual == expected else 'f') + ('p' if actual else 'n')] += 1
                self.assertEqual(actual, expected)
        self.assertEqual(confusion, dict(tp=7, fp=0, tn=10, fn=0))

    def test_context_and_passive_voice(self):
        # Synthetic paraphrases of recurring linguistic patterns; no paper text.
        cases = [
            ('The model has been implemented using MATLAB according to these settings.', True),
            ('Stability was determined using solver X (Kim et al., 2020) interfaced in the MATLAB environment.', True),
            ('The simulated response (computed in MATLAB) was compared with measurements that were not used during calibration.', True),
            ('The data were acquired in MATLAB/Simulink.', True),
            ('A MATLAB script was used to extract features such as width and height.', True),
            ('Data processing was conducted using tools such as Excel and MATLAB.', True),
            ('Kim’s study performed simulations using MATLAB.', False),
            ('Other tools in use include R, MATLAB software, and Python.', False),
            ('The technique is widely used with libraries such as MATLAB and R.', False),
            ('The output can be exported to ensure compatibility with a range of numerical tools, including MATLAB.', False),
            ('Algorithms for simulation, such as solver X, using MATLAB [12].', False),
            ('The analysis was not performed using MATLAB.', False),
            ('The software was implemented in Python rather than MATLAB.', False),
            ('We used MATLAB and not Simulink.', True),
        ]
        for clause, expected in cases:
            with self.subTest(clause=clause):
                self.assertEqual(bool(collector.evidence_matches([clause])), expected)

    def test_product_attribution_is_clause_local(self):
        matches = collector.evidence_matches(['We used MATLAB and not Simulink.'])
        self.assertEqual({product for product, _ in matches}, {'matlab'})

    def test_coordinated_product_negation(self):
        for clause in [
            'Neither MATLAB nor Simulink was used in this study.',
            'MATLAB and Simulink were not used in this study.',
            'MATLAB/Simulink was not used in this study.',
            'Simulink or MATLAB was never employed.',
        ]:
            with self.subTest(clause=clause):
                self.assertEqual(collector.evidence_matches([clause]), [])
        for clause, expected in [
            ('MATLAB was used for analysis but Simulink was not employed.', {'matlab'}),
            ('MATLAB and Simulink were used for analysis.', {'matlab', 'simulink'}),
            ('We used MATLAB/Simulink to model a sensor that was not calibrated.', {'matlab', 'simulink'}),
            ('The measurement in MATLAB was compared with signals that were not used in calibration.', {'matlab'}),
        ]:
            with self.subTest(clause=clause):
                products = {product for product, _ in collector.evidence_matches([clause])}
                self.assertEqual(products, expected)

    def test_only_positive_clause_is_quoted(self):
        blocks = ['Previous work used MATLAB; we used Simulink.',
                  'MATLAB was not used. We simulated in Simulink.',
                  'Our analysis used MATLAB, instead of Simulink.']
        quotes = collector.evidence_blocks(blocks)
        self.assertEqual(quotes, ['we used Simulink.', 'We simulated in Simulink.', 'Our analysis used MATLAB'])

    def test_verify_short_evidence_and_status(self):
        paper = work('10.1234/fixture', '2026-11-01')
        html = '<p>' + 'Background text. ' * 200 + '</p><p>We used MATLAB.</p>'
        with patch.object(collector.legacy, 'request', return_value={'url':paper['doi'], 'body': html}):
            result = collector.verify(paper, {})
        self.assertEqual(result['products'], ['MATLAB'])
        self.assertEqual(result['quotes'], 'We used MATLAB.')
        self.assertEqual(paper['_verification_reason'], 'confirmed')

    def test_verify_blocked_reason_is_retryable(self):
        paper = work('10.1234/fixture', '2026-11-01')
        with patch.object(collector.legacy, 'request', return_value={'url':paper['doi'], 'body': 'Access Denied'}):
            result = collector.verify(paper, {})
        self.assertIsNone(result)
        self.assertEqual(paper['_verification_reason'], 'blocked_or_unavailable')
        self.assertFalse(paper.get('_complete_negative', False))

    def test_only_explicit_open_pdf_and_not_blocked_host(self):
        from blacklight.oa_pdf import pdf_locations
        allowed = 'https://www.mdpi.com/a/pdf'
        paper = {'locations': [
            {'pdf_url':allowed, 'is_oa':False},
            {'pdf_url':allowed, 'is_oa':True},
            {'pdf_url':allowed, 'is_oa':True},
            {'pdf_url':'http://www.mdpi.com/b/pdf', 'is_oa':True},
            {'pdf_url':'https://other.invalid/c.pdf', 'is_oa':True},
            {'pdf_url':'https://www.nature.com/d.pdf', 'is_oa':True}]}
        self.assertEqual(list(pdf_locations(paper, collector.PUBLISHERS, {'www.nature.com'})), [allowed])

    def test_verify_open_pdf_fallback_without_completeness_claim(self):
        paper = work('10.1234/fixture', '2026-11-01')
        pdf = 'https://www.mdpi.com/a/pdf'
        paper['locations'] = [{'is_oa':True, 'pdf_url':pdf}]
        for mention, expected in [('We used MATLAB.', True), ('No software usage was reported.', False)]:
            with patch.object(collector.legacy, 'request', return_value={'url':paper['doi'], 'body':'<p>Landing page</p>'}), \
                    patch.object(collector, 'pdf_body', return_value=(['Background text. ' * 200, mention], pdf)):
                row = collector.verify(paper, {})
            self.assertEqual(bool(row), expected)
            if row:
                self.assertEqual(row['evidence_urls'], [pdf])
            self.assertFalse(paper.get('_complete_negative', False))

    def test_pdf_extractor_stops_at_references(self):
        from blacklight import oa_pdf
        from unittest.mock import Mock
        pages = [Mock(), Mock()]
        pages[0].extract_text.return_value = 'Methods\nWe used MATLAB.\nReferences\nPrior work used Simulink.'
        pages[1].extract_text.return_value = 'Should not be traversed.'
        reader = Mock(is_encrypted=False, pages=pages)
        with patch.object(oa_pdf,'PdfReader',return_value=reader):
            self.assertEqual(oa_pdf.extract_pdf(b'%PDF- test'), ['Methods We used MATLAB.'])
        pages[1].extract_text.assert_not_called()
        self.assertEqual(oa_pdf.extract_pdf(b'<html>denied</html>'), [])
