import unittest

from unittest.mock import patch

from blacklight.collector import evidence_blocks, verify
from blacklight.products import software_products


class ProductTests(unittest.TestCase):
    def test_abstract_evidence_can_publish_when_full_text_is_unavailable(self):
        cases = (
            ('A MATLAB code is provided along with the paper for a reference.', 'accompanying code or model'),
            ('The controller is implemented in Simulink.', 'reported software use'),
            ('MATLAB code will be provided in future work.', None),
            ('We used Matlab, Bangladesh as a study site.', None),
            ('MATLAB is a common numerical tool.', None),
        )
        for text, source in cases:
            paper = {'doi': 'https://doi.org/10.1234/example', 'title': 'MATLAB code is provided'}
            with self.subTest(text=text), patch('blacklight.collector.legacy.abstract', return_value=text), \
                    patch('blacklight.collector.legacy.request', return_value={'error': 'unavailable'}), \
                    patch('blacklight.collector.pdf_urls', return_value=[]):
                row = verify(paper, {})
                if source:
                    self.assertEqual(row['source'], 'Abstract evidence · ' + source)
                    self.assertEqual(row['quotes'], text)
                    self.assertEqual(row['evidence_urls'], [paper['doi']])
                else:
                    self.assertIsNone(row)

    def test_place_only(self):
        for place in ('Matlab, Bangladesh', 'Matlab HDSS', 'Matlab Hospital',
                      'Matlab Health and Demographic Surveillance System', 'Matlab Upazila'):
            text = f'We used survey data from {place} to calculate the incidence of illness in the cohort.'
            with self.subTest(place=place):
                self.assertEqual(evidence_blocks([text]), [])
                self.assertEqual(software_products(text), [])

    def test_mixed_mentions(self):
        text = 'Data from Matlab, Bangladesh were processed using Simulink software for this study.'
        self.assertEqual(software_products(text), ['Simulink'])
        self.assertEqual(evidence_blocks([text]), [text])
        text += ' Additional calculations used MATLAB R2024b.'
        self.assertEqual(software_products(text), ['MATLAB', 'Simulink'])

    def test_excerpt_centers_on_software(self):
        text = 'Matlab, Bangladesh ' + 'survey data ' * 60 + 'were analysed using Matlab.'
        self.assertIn('using Matlab.', evidence_blocks([text])[0])
