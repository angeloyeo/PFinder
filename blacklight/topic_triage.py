"""Crosswalk DOI-matched OpenAlex topics to PFinder's application areas."""

from .taxonomy import apply_field_review, classify_text

# Specific topics take precedence over their OpenAlex subfield and field.
# IDs keep these mappings stable when OpenAlex revises a display name.
TOPIC_FIELDS = {
    'T10228': ('Energy & Power',),  # Multilevel Inverters and Converters
    'T10175': ('Energy & Power',),  # Advanced DC-DC Converters
    'T10573': ('Energy & Power',),  # Power Quality and Harmonics
    'T11102': ('Energy & Power',),  # HVDC Systems and Fault Protection
    'T11230': ('Energy & Power',),  # Innovative Energy Harvesting Technologies
    'T10740': ('Energy & Power', 'Control Systems'),  # Wind Turbine Control Systems
    'T10223': ('Energy & Power', 'Control Systems'),  # Microgrid Control and Optimization
    'T10504': ('Control Systems',),  # Sensorless Control of Electric Motors
    'T10768': ('Automotive',),  # Electric Vehicles and Infrastructure
    'T10052': ('Image Processing & Computer Vision', 'Clinical Medicine & Rehabilitation'),  # Medical Image Segmentation
    'T12923': ('Image Processing & Computer Vision',),  # Digital Image Processing Techniques
    'T12859': ('Image Processing & Computer Vision',),  # Cell Image Analysis Techniques
    'T13816': ('Signal Processing',),  # Advanced Signal Processing Techniques
    'T10801': ('Radar',),  # Synthetic Aperture Radar Applications and Techniques
    'T10891': ('Radar', 'Signal Processing'),  # Radar Systems and Signal Processing
    'T10575': ('Wireless Communications',),  # Wireless Communication Networks Research
    'T10851': ('Wireless Communications',),  # Optical Wireless Communication Technologies
    'T12791': ('Wireless Communications',),  # Full-Duplex Wireless Communications
    'T10080': ('Wireless Communications',),  # Energy Efficient Wireless Sensor Networks
    'T10187': ('RF & Mixed Signal',),  # Radio Frequency Integrated Circuit Design
    'T11032': ('FPGA, ASIC & SoC Development', 'Test & Measurement (T&M)'),  # VLSI and Analog Circuit Testing
    'T11522': ('FPGA, ASIC & SoC Development',),  # VLSI and FPGA Design Techniques
    'T12941': ('FPGA, ASIC & SoC Development',),  # Embedded Systems and FPGA Design
    'T13292': ('FPGA, ASIC & SoC Development',),  # Embedded Systems and FPGA Applications
    'T10743': ('Code Verification',),  # Software Testing and Debugging Techniques
    'T11413': ('Computational Finance', 'Mathematics & Optimization'),  # Risk and Portfolio Optimization
    'T10887': ('Computational Biology',),  # Bioinformatics and Genomic Networks
    'T13937': ('Computational Biology',),  # Genetics, Bioinformatics, and Biomedical Research
    'T12254': ('Computational Biology', 'AI & Statistics'),  # Machine Learning in Bioinformatics
    'T10358': ('Clinical Medicine & Rehabilitation',),  # Advanced Radiotherapy Techniques
    'T11486': ('Robotics & Autonomous Systems',),  # Micro and Nano Robotics
    'T11023': ('Robotics & Autonomous Systems', 'Clinical Medicine & Rehabilitation'),  # Rehabilitation Robotics
}

SUBFIELD_FIELDS = {
    'Aerospace Engineering': 'Aerospace & Defense',
    'Artificial Intelligence': 'AI & Statistics',
    'Automotive Engineering': 'Automotive',
    'Biomaterials': 'Bioengineering',
    'Biomedical Engineering': 'Bioengineering',
    'Computer Vision and Pattern Recognition': 'Image Processing & Computer Vision',
    'Control and Systems Engineering': 'Control Systems',
    'Instrumentation': 'Test & Measurement (T&M)',
    'Management Science and Operations Research': 'Mathematics & Optimization',
    'Physical Therapy, Sports Therapy and Rehabilitation': 'Clinical Medicine & Rehabilitation',
    'Occupational Therapy': 'Clinical Medicine & Rehabilitation',
    'Signal Processing': 'Signal Processing',
    'Statistics and Probability': 'AI & Statistics',
    'Statistics, Probability and Uncertainty': 'AI & Statistics',
}
OPENALEX_FIELDS = {
    'Energy': 'Energy & Power',
    'Mathematics': 'Mathematics & Optimization',
    'Medicine': 'Clinical Medicine & Rehabilitation',
    'Neuroscience': 'Neuroscience',
}


def field_evidence(topic_ids, catalog, *, paper_text='', doi=None):
    """Return each supported PFinder field and the topic IDs that justify it."""
    evidence = {}
    for rank, key in enumerate(dict.fromkeys(topic_ids)):
        if key not in catalog:
            continue
        _, _, field, subfield = catalog[key]
        fields = TOPIC_FIELDS.get(key)
        if fields is None:
            match = SUBFIELD_FIELDS.get(subfield) or OPENALEX_FIELDS.get(field)
            fields = (match,) if match else ()
        for name in fields:
            # A secondary topic such as biomimetic flight also covers swimming
            # microrobots. Require independent support for its aerospace label.
            if name == 'Aerospace & Defense' and rank and name not in classify_text(paper_text):
                continue
            evidence.setdefault(name, []).append(key)
    allowed = apply_field_review(doi, list(evidence))
    return {field: evidence[field] for field in sorted(evidence, key=str.casefold) if field in allowed}
