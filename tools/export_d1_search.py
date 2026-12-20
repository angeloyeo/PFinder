"""Generate the text and sort keys used by D1 search."""

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from blacklight.snapshot import read
from tools.export_d1 import literal


def search_keys(row):
    text = " ".join([
        row["title"], row["journal"], row["doi"], row["quotes"],
        row["affiliations"], *row["authors"], *row["universities"], *row["fields"],
    ]).lower()
    # JavaScript compares UTF-16 code units when sorting titles.
    title_key = row["title"].lower().encode("utf-16-be").hex()
    return text, title_key


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    rows, _ = read(ROOT / "data")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8", newline="\n") as output:
        for row in rows:
            text, title_key = search_keys(row)
            values = ", ".join(map(literal, (row["doi"].lower(), text, title_key, row["doi"])))
            output.write(
                "INSERT INTO paper_search (doi, search_text, title_key, original_doi) "
                f"VALUES ({values}) ON CONFLICT(doi) DO UPDATE SET "
                "search_text=excluded.search_text, title_key=excluded.title_key, "
                "original_doi=excluded.original_doi;\n"
            )


if __name__ == "__main__":
    main()
