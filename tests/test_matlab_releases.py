import tempfile
import unittest

from blacklight.snapshot import read, write


class MatlabReleaseTests(unittest.TestCase):
    def test_snapshot_extracts_current_and_future_release_pairs_from_quotes(self):
        row = {
            'doi': 'https://doi.org/10.1234/release-test',
            'title': 'MATLAB R2028a in the title only',
            'publication_date': '2028-12-01',
            'quotes': (
                'We used MATLAB/Simulink R2026a and MATLAB software (version R2026b). '
                'We repeated the analysis in MATLAB suite (R2027a) and MATLAB ver. r2027B. '
                'The final results used MATLAB version: 24.1. 0 (R2028b). '
                'Related software included Simulink R2028a. '
                'The transcription ends with MATLAB R2082b.'
            ),
        }
        with tempfile.TemporaryDirectory() as directory:
            write(directory, [row], {})
            papers, _ = read(directory, normalize=False)

        self.assertEqual(papers[0]['matlab_releases'],
                         ['R2026a', 'R2026b', 'R2027a', 'R2027b', 'R2028b'])
