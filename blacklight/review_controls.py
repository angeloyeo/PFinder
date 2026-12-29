"""Current manual overrides in the snapshot manifest (no private review records)."""
import hashlib


def review_key(canonical_doi):
    return hashlib.sha256(canonical_doi.lower().encode('utf-8')).hexdigest()


def control(controls, canonical_doi):
    return controls.get(review_key(canonical_doi)) if controls else None
