"""PFinder application areas inferred from article titles and abstracts."""
import re

PATTERNS = {
    'AI & Statistics': r'\b(?:artificial intelligence|machine learning|deep learning|neural network|CNN|LSTM|reinforcement learning|statistic\w*|regression|classification|clustering|bayesian|data-driven)\b',
    'Mathematics & Optimization': r'\b(?:mathematic\w*|optimization|optimisation|optimal|numerical method\w*|differential equation\w*|linear algebra)\b',
    'Signal Processing': r'\b(?:signal processing|signal analysis|filtering|Fourier|wavelet\w*|EEG|ECG|electromyogra\w*|spectral analysis|audio|acoustic\w*)\b',
    'Image Processing & Computer Vision': r'\b(?:image processing|computer vision|image segmentation|image classification|object detection|MRI|imaging|image reconstruction)\b',
    'Control Systems': r'\b(?:control system\w*|controller\w*|PID|model predictive control|feedback control|stability analysis)\b',
    'Test & Measurement (T&M)': r'\b(?:instrumentation|test and measurement|test & measurement|data acquisition|oscilloscope\w*|measurement system\w*|hardware.in.the.loop)\b',
    'RF & Mixed Signal': r'\b(?:RF|radio frequency|mixed.signal|analog circuit\w*|analogue circuit\w*|phase.locked loop|ADC|DAC)\b',
    'Wireless Communications': r'\b(?:wireless|5G|6G|OFDM|MIMO|telecommunication\w*|communication system\w*|channel estimation|beamforming)\b',
    'Radar': r'\b(?:radar|CFAR|synthetic aperture radar)\b',
    'Robotics & Autonomous Systems': r'\b(?:robot\w*|autonomous|autonomy|SLAM|path planning|motion planning|UAV|unmanned|drone\w*)\b',
    'FPGA, ASIC & SoC Development': r'\b(?:FPGA|ASIC|SoC|system.on.chip|VHDL|Verilog|HDL|hardware synthesis)\b',
    'Computational Finance': r'\b(?:computational finance|financial|portfolio|option pricing|stock market|credit risk|derivative pricing)\b',
    'Computational Biology': r'\b(?:computational biology|bioinformatics|genom\w*|proteom\w*|gene expression|systems biology|molecular dynamics|biological model\w*)\b',
    'Code Verification': r'\b(?:code verification|software verification|formal verification|static analysis|model checking|software testing|code coverage)\b',
    'Aerospace & Defense': r'\b(?:aerospace|aircraft|UAV|unmanned aerial|drone|flight|aviation|satellite|spacecraft|rocket|aerodynamic\w*|missile|defen[cs]e|military|electronic warfare)\b',
    'Automotive': r'\b(?:automotive|vehicle\w*|automobile\w*|electric vehicle\w*|powertrain|ADAS|driving|car.following)\b',
}
TITLE_TOPICS = {
    'Neuroscience': r'\b(?:brain|neuroscien\w*|neuroimag\w*|neurons?|hippocamp\w*|cortical|parkinson\w*|alzheimer\w*|seizures?|synap\w*)\b',
    'Clinical Medicine & Rehabilitation': r'\b(?:patients?|clinical|rehabilitat\w*|surgical|surgery|radiotherap\w*|dosimetr\w*|gait|clinical outcomes?)\b',
    'Bioengineering': r'\b(?:bioengineer\w*|biomaterial\w*|biofabricat\w*|organoids?|organ.on.a.chip|tissue engineering|bioelectronic\w*|microfluidic\w*|biosensor\w*)\b',
    'Energy & Power': r'\b(?:batter(?:y|ies)|cathodes?|anodes?|electrolytes?|photovoltaic\w*|solar cells?|fuel cells?|power grids?|energy storage|microgrids?|power electronics|grid.connected inverters?)\b',
}
FIELDS = sorted(PATTERNS.keys() | TITLE_TOPICS.keys(), key=str.casefold)
LEGACY_FIELDS = {'Aerospace': 'Aerospace & Defense', 'Defense': 'Aerospace & Defense',
                 'AI': 'AI & Statistics', 'Data Science': 'AI & Statistics', 'Medical': ''}


def classify_text(text):
    return [field for field, pattern in PATTERNS.items() if re.search(pattern, text, re.I)]


def normalize_topic(topic):
    return LEGACY_FIELDS.get(topic, topic) if isinstance(topic, str) else topic


def normalize_fields(row):
    fields = row.get('fields', [])
    if any(field not in FIELDS for field in fields):
        # Old records lack abstracts. Reclassify from the available title and usage evidence.
        inferred = classify_text(row.get('title', '') + ' ' + row.get('quotes', ''))
        fields = [field for field in FIELDS if field in fields or field in inferred]
    if fields:
        return fields
    title = row.get('title', '')
    for field, pattern in TITLE_TOPICS.items():
        if re.search(pattern, title, re.I):
            return [field]
    return fields
