"""Generate SQL for bootstrapping D1 from a validated PFinder snapshot."""

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from blacklight.snapshot import read


def literal(value):
    return "'" + value.replace("'", "''").replace("\x00", "") + "'"


def write_import(rows, output):
    for row in rows:
        doi = literal(row["doi"].lower())
        values = (
            doi,
            literal(row["publication_date"]),
            literal(row["discovered_at"]),
            literal(json.dumps(row, ensure_ascii=False, separators=(",", ":"))),
        )
        output.write(
            "INSERT INTO papers (doi, publication_date, discovered_at, record_json) "
            f"VALUES ({', '.join(values)}) ON CONFLICT(doi) DO NOTHING;\n"
        )
        for table, column, json_key in (
            ("paper_universities", "university", "universities"),
            ("paper_fields", "field", "fields"),
            ("paper_products", "product", "products"),
        ):
            output.write(
                f"INSERT OR IGNORE INTO {table} (doi, {column}) "
                f"SELECT papers.doi, item.value FROM papers, "
                f"json_each(papers.record_json, '$.{json_key}') AS item "
                f"WHERE papers.doi = {doi};\n"
            )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Path to the generated SQL file")
    args = parser.parse_args()
    rows, _ = read(ROOT / "data")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8", newline="\n") as output:
        write_import(rows, output)
    print(f"Prepared {len(rows)} verified papers for import to {args.output}")


if __name__ == "__main__":
    main()
