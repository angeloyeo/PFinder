"""PFinder application areas inferred from article titles and abstracts."""
import csv
import re
from functools import lru_cache
from pathlib import Path

PATTERNS = {
    'AI & Statistics': r'\b(?:artificial intelligence|machine learning|deep learning|neural network|CNN|LSTM|reinforcement learning|random forests?|statistic\w*|regression|classification|clustering|bayesian|data-driven)\b',
    'Mathematics & Optimization': r'\b(?:mathematic\w*|optimization|optimisation|optimal|numerical method\w*|differential equation\w*|linear algebra)\b',
    'Signal Processing': r'\b(?:signal processing|signal analysis|filtering|Fourier|wavelet\w*|EEG|ECG|electromyogra\w*|spectral analysis|audio|acoustic\w*)\b',
    'Image Processing & Computer Vision': r'\b(?:image processing|computer vision|image segmentation|image classification|object detection|MRI|imaging|image reconstruction)\b',
    'Control Systems': r'\b(?:control system\w*|controller\w*|PID|model predictive control|feedback control|stability analysis)\b',
    'Test & Measurement (T&M)': r'\b(?:instrumentation|test and measurement|test & measurement|data acquisition|oscilloscope\w*|measurement system\w*|hardware.in.the.loop)\b',
    'RF & Mixed Signal': r'\b(?:RF|radio[ -]?frequency|mixed.signal|analog circuit\w*|analogue circuit\w*|phase.locked loop|ADC|DAC|analog(?:ue)?[ -]to[ -]digital convert\w*|digital[ -]to[ -]analog(?:ue)? convert\w*)\b',
    'Wireless Communications': r'\b(?:wireless|5G|6G|OFDM|MIMO|telecommunication\w*|communication system\w*|channel estimation|beamforming)\b',
    'Radar': r'\b(?:radar|CFAR|synthetic aperture radar)\b',
    'Robotics & Autonomous Systems': r'\b(?:robot\w*|autonomous|autonomy|SLAM|path planning|motion planning|UAV|unmanned|drone\w*)\b',
    'FPGA, ASIC & SoC Development': r'\b(?:FPGAs?|ASICs?|SoC|systems?[ -]on[ -](?:a[ -])?chip|VHDL|Verilog|HDL|hardware description language|hardware synthesis)\b',
    'Computational Finance': r'\b(?:computational finance|quantitative finance|financial|portfolio|option pricing|stock market|credit risk|derivative pricing)\b',
    'Computational Biology': r'\b(?:computational biology|bioinformatics|genom\w*|proteom\w*|gene expression|systems biology|molecular dynamics|biological model\w*)\b',
    'Code Verification': r'\b(?:code verification|software verification|formal verification|static analysis|model checking|software testing|code coverage)\b',
    'Aerospace & Defense': (
        r'\b(?:aerospace|aircraft|airplanes?|airliners?|avionics|aviation|air traffic|'
        r'UAVs?|unmanned aerial|drones?|rotorcraft|quadrotors?|eVTOL|spacecraft|spaceflight|space stations?|'
        r'satellites?|rockets?|missiles?|flight|airfoils?|aerofoils?|'
        r'electrospray (?:thrusters?|propulsion)|space situational awareness|'
        r'(?:fixed|flexible|aircraft|rotary)[ -]wing(?:s|ed)?|'
        r'military|electronic warfare|(?:national|air|ballistic missile) defen[cs]e|'
        r'defen[cs]e[- ](?:industry|sector|contractors?|forces|grade|related applications))\b'
    ),
    'Automotive': (
        r'\b(?:automotive|vehicles?|vehicular|automobile\w*|powertrain|ADAS|car.following|'
        r'(?:autonomous|automated|urban|highway|off.road|drunk|distracted) driving|'
        r'driving (?:cycles?|simulat\w+|licen[cs]es?|safety|behaviou?r|performance|styles?))\b'
    ),
    'Neuroscience': r'\b(?:neural oscillations?|neural circuits?|prefrontal cortex|amygdala|parkinson\S* disease)\b',
    'Energy & Power': r'\b(?:battery (?:state[ -]of[ -]charge|management)|photovoltaic systems?|wind turbines?|microgrids?)\b',
}

# Ignore a homonym only for the affected field. An independent clue in the
# same paper (e.g. an FPGA implementing a battery SOC estimator) still counts.
FIELD_EXCLUSIONS = {
    'Aerospace & Defense': (
        (r'\b(?:times?[ -]of[ -]flight|l[eé]vy[ -]flights?|core[ -]satellites?|'
         r'micro[ -]satellites?|satellite (?:cells?|lesions?|nodules?|droplets?|peaks?)|'
         r'(?:department|ministry) of (?:national )?defen[cs]e)\b', ''),
        (r'\b(?:freeze|fight)[ /-]+(?:or[ /-]+)?flight\b|\bflight[ /-]+(?:or[ /-]+)?freeze\b|'
         r'\b(?:insects?|bats?|birds?|moths?|bees|hoverflies|butterflies|hummingbirds?|echolocation|'
         r'flight muscles?|centrifuge tests?|knuckleball|jump height|swim start|tokamak)\b',
         r'(?<!robotic )(?<!parabolic )\bflight\b(?! (?:control systems?|crew|deck|avionics))'),
    ),
    'FPGA, ASIC & SoC Development': (
        (r'\b(?:states?[ -]of[ -]charge|standard[ -]of[ -]care|sense of coherence|'
         r'secondary ossification cent(?:er|re)|second[ -]order[ -]cone|soil organic carbon)\b', r'\bSOC\b'),
        (r'\bhigh[ -]density lipoproteins?\b', r'\bHDL\b'),
        (r'\bacid[ -]sensing ion channels?\b', r'\bASICs?\b'),
    ),
    'RF & Mixed Signal': (
        (r'\b(?:random forests?|rectus femoris|renewable fraction|rapid[ -]fall)\b', r'\bRF\b(?![ -](?:coils?|pulses?|amplifiers?|circuits?|receivers?|transmitters?)\b)'),
        (r'\b(?:apparent diffusion coefficients?|actuator duty cycle|antibody[ -]drug conjugates?)\b', r'\bADC\b'),
    ),
    'Wireless Communications': (
        (r'\bwireless headstages?\b', ''),
    ),
    'Robotics & Autonomous Systems': (
        (r'\b(?:cell[ -](?:non[ -])?autonomous|cellular autonomy)\b', ''),
    ),
    'Automotive': (
        (r'\bADAS[ -](?:Cog\w*|3D)\b', ''),
        (r'\b(?:vehicle[ -](?:treated|controlled|injected)|(?:delivery|drug carrier) vehicles?|'
         r'(?:saline|placebo|vehicle) (?:group|control)|(?:mice|rats) (?:received|treated with))\b',
         r'(?<!road )(?<!electric )(?<!motor )(?<!passenger )\bvehicles?\b'),
        (r'\b(?:unmanned (?:aerial|underwater|surface)|autonomous underwater|remotely operated underwater|'
         r'aerial|underwater|space launch|space) vehicles?\b', ''),
    ),
    'Computational Finance': (
        (r'\bfinancial (?:disclosures?|conflicts? of interest|burdens?|damages?|penalties)\b|'
         r'\b(?:operator|algorithm) portfolio\b', ''),
    ),
}
_patterns = {field: re.compile(pattern, re.I) for field, pattern in PATTERNS.items()}
_exclusions = {field: [(re.compile(cue, re.I), re.compile(mask, re.I) if mask else None)
                       for cue, mask in rules] for field, rules in FIELD_EXCLUSIONS.items()}
_hyphens = str.maketrans('‐‑‒–—−', '------')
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
    text = text.translate(_hyphens)
    matches = []
    for field, pattern in _patterns.items():
        if not pattern.search(text):
            continue
        evidence = text
        for cue, mask in _exclusions.get(field, ()):
            if mask is None:
                evidence = cue.sub(' ', evidence)
            elif cue.search(text):
                evidence = mask.sub(' ', evidence)
        if field not in _exclusions or pattern.search(evidence):
            matches.append(field)
    return matches


def normalize_topic(topic):
    return LEGACY_FIELDS.get(topic, topic) if isinstance(topic, str) else topic


@lru_cache(maxsize=1)
def _paper_reviews():
    path = Path(__file__).resolve().parents[1] / 'data' / 'reviewed-paper-fields.csv'
    with path.open(encoding='utf-8', newline='') as stream:
        return {r['doi'].lower(): (set(r['removed'].split(' | ')), r['added'].split(' | ') if r['added'] else [])
                for r in csv.DictReader(stream)}


def apply_field_review(doi, fields):
    """Keep reviewed additions and removals when a DOI is collected or enriched again."""
    decision = _paper_reviews().get(doi.lower()) if doi else None
    if decision is None:
        return fields
    removed, added = decision
    return list(dict.fromkeys(f for f in [*fields, *added] if f not in removed))


def normalize_fields(row):
    fields = row.get('fields', [])
    if any(field not in FIELDS for field in fields):
        # Old records lack abstracts. Reclassify from the available title and usage evidence.
        inferred = classify_text(row.get('title', '') + ' ' + row.get('quotes', ''))
        fields = [field for field in FIELDS if field in fields or field in inferred]
    # Stored labels belong to this snapshot. D1 also reads historical
    # snapshots here to determine which papers need a fresh upsert.
    if fields:
        return fields
    title = row.get('title', '')
    fields = next(([field] for field, pattern in TITLE_TOPICS.items()
                   if re.search(pattern, title, re.I)), [])
    return apply_field_review(row.get('doi'), fields)
