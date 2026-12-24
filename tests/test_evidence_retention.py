"""Reviewed usage passages that the proposed clause matcher missed.

Ellipses join excerpts from the same source paragraph. Keep the DOI with each
case so future changes can be checked against the surrounding article text.
"""
import unittest

from blacklight.collector import evidence_blocks


class EvidenceRetention(unittest.TestCase):
    def test_reviewed_usage(self):
        examples = {
            '10.3389/fbioe.2023.895745':
                'In this study, MATLAB (2018a, MathWorks Inc. Natick, MA, United States) was used to calculate h 1 and h 2',
            '10.3389/fgene.2021.784664':
                'For reconstruction of the above signaling networks MATLAB Simbiology toolbox (7.11.1.866) and (9.9.0.1467703)',
            '10.1109/ojemb.2024.3401098':
                'We synthetically produced the training data through Field II [32], [33] in Matlab (The MathWorks, Natick, MA, USA)',
            '10.3390/s22103779':
                'a pressure control unit was used to adjust the mechanical stimuli on the thigh. '
                'The proposed pressure control unit comprises MATLAB Simulink Real-Time',
            '10.3389/frobt.2026.1889141':
                'a centralized control structure based on MATLAB and Stateflow logic manages high-level scheduling. '
                'YOLOv2-based object detection on simulated RGB-D cameras',
            '10.1002/advs.202404163':
                'Based on the Simulink toolbox of MATLAB, the error vector magnitude (EVM) is 13%, '
                'the modulation error ratio (MER) is 25.2 dB',
            '10.5603/cj.99667':
                'to measure the proximal and distal edges of the balloon at the limit of the balloon parallelism '
                '(ImageJ and Matlab software, MathWorks, Inc., MA, US).',
            '10.1038/s41598-024-81029-2':
                'calculated for every 20-msec-long bin with a step size of 5 msec. … '
                'our customized MATLAB code randomly chose 50 spike trains',
            '10.1038/s44319-025-00641-z':
                'RNA sequencing data were visualised with custom Matlab (Mathworks) scripts, which are available in figure data sources.',
            '10.1167/iovs.66.14.56':
                'Macular hump positions were determined automatically by a MATLAB program '
                '(version 2018a; The MathWorks, Inc., Natick, MA, USA)',
            '10.1016/j.heliyon.2024.e38981':
                'the three phase half bridge rectifier used as the PFC. … '
                'the switching pulses are produced for the six switches of the PFC rectifier. '
                'The MATLAB SIMULINK realization of the complete control system for the PFC section is shown in Fig. 6',
            '10.3390/ma15093320':
                'As for the other parameters of the GA algorithm, every function is set up with default options in the Matlab optimization toolbox [20].',
            '10.1109/ojemb.2024.3508477':
                'the hyperparameters were optimized according to the built-in routines present in MATLAB '
                'which leverage on bayesian optimization [33]. … a 5-fold cross-validation was performed.',
            '10.1016/j.idm.2023.05.013':
                'were built using Simbiology® (a product of MATLAB, version 2018a, MathWorks, Natick, MA., USA) '
                'based on the previously published articles (Rajoli et al., 2015; Saeheng et al., 2019).',
            '10.1109/tro.2023.3315966':
                'The LabVIEW GUI continuously transfers and receives data with MATLAB R2021 (Mathworks, USA) over the TCP/IP protocol',
            '10.1109/access.2021.3067311':
                'The entire experiment was built in a MATLAB environment. … '
                'were implemented using the default parameters',
            '10.1016/j.dib.2023.109874':
                'MATLAB code is saved in a folder labelled ‘Code’ [3]. Data collection code … '
                'Data processing code … Code to generate figures of the processed dataset is also included',
            '10.1038/s41598-023-38316-1':
                'The user operates a host PC running Matlab Simulink 2019b (The MathWorks Inc., Natick, USA) and dSPACE Control Desk 7.1',
            '10.1109/access.2024.3395008':
                'An iterative gradient-based optimization approach was implimented in MATLAB for the parameter estimation. '
                '… variance-based global sensitivity analyses were carried out',
            '10.3390/s21072488':
                'the down sampling was done by the integer factor method (e.g., “downsample” in Matlab). '
                '… the normalized angular frequency (ω0) was recalculated',
            '10.1007/s10439-024-03474-4':
                'The LPM was then solved in SIMULINK (MathWorks Inc., Massachusetts, U.S.). '
                'The simulated hemodynamics of a BiVAD-supported condition',
        }
        for doi, passage in examples.items():
            with self.subTest(doi=doi):
                self.assertTrue(evidence_blocks([passage]))

    def test_planned_analysis(self):
        # 10.2196/48485 describes a study protocol.
        self.assertFalse(evidence_blocks(['Data analysis will be performed with MATLAB R2021b (MathWorks).']))
