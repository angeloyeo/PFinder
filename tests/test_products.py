import unittest

from blacklight.collector import evidence_blocks
from blacklight.products import software_products


class ProductTests(unittest.TestCase):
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
