"""Identify software names without counting the Matlab study site in Bangladesh."""
import re

_PRODUCT = re.compile(r'\b(MATLAB|Simulink)\b', re.I)
_PLACE = re.compile(
    r'Matlab(?:,?\s+(?:rural\s+)?Bangladesh|\s+in\s+Bangladesh|'
    r'\s+Health\s+and\s+(?:Demographic|Social)|\s+(?:Hospital|HDSS|Upazila)|'
    r',\s+a\s+rural\s+area)\b', re.I)


def software_mentions(text):
    for match in _PRODUCT.finditer(text):
        if not _PLACE.match(text, match.start()):
            yield match


def software_products(text):
    names = {match.group().lower() for match in software_mentions(text)}
    return [name for name in ('MATLAB', 'Simulink') if name.lower() in names]
