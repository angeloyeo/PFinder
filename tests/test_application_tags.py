import unittest

from blacklight.taxonomy import apply_field_review, classify_text, normalize_fields
from blacklight.topic_triage import field_evidence


class ApplicationTagTests(unittest.TestCase):
    def test_homonyms_and_independent_evidence_on_the_same_paper(self):
        cases = [
            ('Aerospace & Defense', 'Time-of-flight PET of freeze-or-flight responses', 'aircraft cabin'),
            ('Aerospace & Defense', 'Lévy flight for wind turbine aerodynamics', 'UAV'),
            ('Aerospace & Defense', 'Satellite cells in immune defense', 'spaceflight'),
            ('FPGA, ASIC & SoC Development', 'State of charge (SOC) estimation', 'FPGA'),
            ('RF & Mixed Signal', 'Random forest (RF) analysis of apparent diffusion coefficients (ADC)', 'RF coil'),
            ('Automotive', 'Unmanned aerial vehicle for mapping', 'road vehicle'),
            ('Automotive', 'Mechanisms driving disease in vehicle-treated mice', 'electric vehicle'),
            ('Robotics & Autonomous Systems', 'Cell-autonomous response', 'surgical robot'),
        ]
        for field, text, independent in cases:
            with self.subTest(field=field, text=text):
                self.assertNotIn(field, classify_text(text))
                self.assertIn(field, classify_text(f'{text} using a {independent}'))

    def test_review_survives_recollection_and_leaves_new_fields_intact(self):
        doi = 'https://doi.org/10.1073/PNAS.2308762120'
        fields = ['Signal Processing', 'Wireless Communications', 'Aerospace & Defense', 'AI & Statistics']
        self.assertEqual(normalize_fields({'doi': doi, 'fields': fields}), fields)
        reviewed = apply_field_review(doi, fields)
        self.assertEqual(reviewed, ['Signal Processing', 'AI & Statistics', 'Neuroscience'])
        self.assertEqual(apply_field_review(doi, reviewed), reviewed)

    def test_secondary_aerospace_topic_needs_independent_evidence(self):
        catalog = {'one': ['Marine transport', '', 'Engineering', 'Ocean Engineering'],
                   'two': ['Navigation', '', 'Engineering', 'Aerospace Engineering']}
        self.assertEqual(field_evidence(['one', 'two'], catalog, paper_text='Underwater glider'), {})
        self.assertEqual(field_evidence(['one', 'two'], catalog, paper_text='Aircraft navigation'),
                         {'Aerospace & Defense': ['two']})
        self.assertEqual(field_evidence(['two'], catalog, doi='https://doi.org/10.1073/pnas.2308762120'), {})
