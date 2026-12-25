"""Extract a DOI-only import queue from an official Softcite Parquet subset."""

import argparse
import csv
from pathlib import Path

import duckdb


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("subset", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with duckdb.connect() as db:
        rows = db.execute(r"""
            SELECT lower(trim(p.doi)) AS doi, max(p.published_year) AS year,
                   string_agg(DISTINCT lower(trim(m.software_normalized)), '|' ORDER BY lower(trim(m.software_normalized))) AS products,
                   max(CASE WHEN regexp_matches(p.pmcid, '^PMC[0-9]+$') THEN p.pmcid END) AS pmcid
            FROM read_parquet(?) p JOIN read_parquet(?) m USING (paper_id)
            WHERE p.published_year >= 2021
              AND lower(trim(m.software_normalized)) IN ('matlab', 'simulink')
              AND regexp_matches(trim(p.doi), '^10\.[0-9]{4,9}/[^[:space:],|]+$')
            GROUP BY 1 ORDER BY max(CASE WHEN regexp_matches(p.pmcid, '^PMC[0-9]+$') THEN 1 ELSE 0 END) DESC, 2 DESC, 1
        """, [str(args.subset / "papers.parquet"), str(args.subset / "mentions.pdf.parquet")]).fetchall()
    with args.output.open("w", encoding="utf-8", newline="") as stream:
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow(("doi", "year", "products", "pmcid"))
        writer.writerows(rows)
    print(f"{len(rows)} candidate DOIs")


if __name__ == "__main__":
    main()
