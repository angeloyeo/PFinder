# MATLAB discovery audit, 23 December 2026

Baseline commit `7e1b035`. The tracked CSV has 10,828 verified rows. None of
the four DOIs occurs in its generated search keys or the tracked verification
attempts. CI can restore additional progress from cache. The last recorded
windows were 22 November–22 December 2026 and January 2021, excluding all
four. The logs do not establish which earlier pages were fetched.

## Observations

Each OpenAlex singleton lookup succeeded. All four have Japanese education
affiliations. “Indexed” here means OpenAlex reports `has_fulltext`. Its PDF
and GROBID flags agreed. These flags do not prove a keyword match. OpenAlex
returned HTTP 429 for MATLAB search, full-text search, title/abstract search
and the expanded OR query. The shared anonymous budget was exhausted.
No OpenAlex ranks, page misses or successful live rerun can be inferred.

| DOI and OpenAlex work | Published / type | Indexed / MATLAB in abstract | Before | After |
|---|---|---|---|---|
| [10.1007/s10916-026-02342-z](https://openalex.org/W7126087527) | Jan 29 / article | yes / no | Absent upstream of snapshot. Baseline verifier succeeded when given the work directly. | Europe PMC discovery returned it. Both [PMC HTML](https://pmc.ncbi.nlm.nih.gov/articles/PMC12855435/) and [body XML](https://www.ebi.ac.uk/europepmc/webservices/rest/PMC12855435/fullTextXML) independently yielded MATLAB AppDesigner evidence. |
| [10.26868/30805880.2026.450](https://openalex.org/W7244551789) | Nov 16 / conference-paper | yes / yes | Article filter excluded it. OpenAlex created the work Dec 6. | Eligible in both search paths. The publisher landing page and advertised PDF returned a CAPTCHA. Unverified. |
| [10.24433/co.7636709.v1](https://openalex.org/W7225325495) | Nov 5 / software | no / yes | Excluded by type. No verified article text. | Still excluded. A software capsule alone is insufficient publication evidence. |
| [10.3390/bdcc10110378](https://openalex.org/W7155102990) | Nov 5 / article | no / yes | Eligible. Direct [HTML](https://www.mdpi.com/2504-2289/10/11/378) replay produced six blocks, 886 characters, below the 2,500 threshold. | Same response with html-p paragraphs yielded MATLAB R2025b in the development environment. Live keyword inclusion unknown. |

Europe PMC DOI queries with and without MATLAB returned only the first
record. A separate search without DOI returned it third of 91 for
`(MATLAB OR Simulink) AND OPEN_ACCESS:Y AND FIRST_PDATE:[2026-01-01 TO 2026-01-31] AND AFF:"Japan"`.
This is a historical search when that month and country rotate into scope.
Europe PMC discovers DOIs independently. Normal collection still resolves
them through OpenAlex. No abstract alone is accepted.

Direct verification ran against publisher responses before the changes.
The updated parser replayed the saved responses, including a simulated
HTML outage for the XML test. The resulting two rows passed the local D1
sync handler with SQLite migrations and a revision checkpoint. Exact DOI
queries with JP and MATLAB filters returned 1, 0, 0, 1 in order in both
the Worker and frontend matching function. Recent-only or date filters
can hide older results. Live Worker requests returned 403 for all four.
No production D1 access, deployment, CSV update or Vectorize write occurred.

## Operating limits

- OpenAlex now requests 100 selected-field records per page instead of 50.
  Daily defaults still cap each query at two pages and verification at 150
  candidates, with up to half reserved for historical results. Look for
  `capped` in JSON logs. The rotating country also checks days 31 through
  61 before the end date, up to four extra requests at default settings.
- Europe PMC adds one combined query per daily window, capped at 100 hits,
  with deduplicated OpenAlex resolution in batches of 40. The XML fallback
  runs only for open-access PMC metadata after HTML fails to confirm.
  A missing mention in a complete parsed PMC body is recorded separately
  from inaccessible text. Neither outcome publishes a row.
- Keep MATLAB and Simulink as discovery terms. The three positive abstracts
  already contain MATLAB. Broad vendor terms would compete for limited
  verification slots. Springer text mining services would add credentials
  and rights checks for a case already covered by PMC. MDPI HTML suffices
  here. No publisher API entitlement or accessible IBPSA PDF was established.
- Run `python -m unittest discover -s tests -p test_discovery_regression.py`
  for offline fixtures. They test selection and evidence handling, not
  current provider coverage.

## Follow-up with an activated OpenAlex key

On 23 December the same DOI-restricted live searches returned all four
works for MATLAB and just the conference paper for Simulink. MATLAB in
title/abstract returned all except Springer. The fulltext.search filter
returned all four, including works with has_fulltext=false, so it is not
evidence of a readable article body. A November 2026 MATLAB query with
the 14-country and article/conference filters returned 4,326 hits, far
above the historical cap of five 100-record pages. These checks establish
query eligibility, not a work's rank or inclusion in a particular run.

The historical workflow runs up to six workers sharing one key. Pace the
combined search traffic below 30 requests per second and retry a short
Retry-After once. Daily exhaustion stops the run's further requests.

## Resuming historical collection

The quarterly workflow records progress for each affiliation country and
calendar month in `data/backfill/<country>/<YYYY-MM>.json`. OpenAlex search
pages, Europe PMC cursors, and DOIs awaiting full-text evidence are saved
alongside the verified paper delta. An inaccessible body stays in the queue.
A checked full body with no product mention has a recorded source URL.

Rerun the historical workflow for the same countries and starting quarter.
Each worker reads the published checkpoints, visits the least recently
checked unfinished months first, and shares its verification budget across
them. The job summary reports outstanding searches and DOIs per month. A
quarter completes when both counts reach zero for all requested months and
countries. This describes the configured searches, including their filters
and the supplementary providers' result limits.

The June 2022 Korean MATLAB search returned 174 records, including 163
distinct DOIs with a Korean university affiliation. The December 2026
review checked the 140 candidates outside the archive. The initial checkpoint
records the completed MATLAB pages, outstanding full-text checks, and the
separate Simulink and supplementary searches. The offline Gimpo Airport
regression starts from a country, month, and keyword, builds the site, and
tests the search filter shipped to the browser.

## Softcite historical discovery

PFinder uses the official Softcite Extractions 1% paper sample as an
independent candidate list. Each weekly run checks up to 60 unprocessed DOI
candidates. Use **Refresh papers and publish Pages** with **Verify the next
batch of Softcite candidates** for an extra pass. The job records its position
in the collection manifest. Unresolved and unverified DOIs stay on the review
list. They are not treated as confirmed negatives.

The candidate list contains filtered, deduplicated DOI, product labels, and available PMCID links.
Howison, Lopez, Karthik, Beason, and Pulsakar, *Softcite Extractions from
the Open Access Literature*, [Zenodo](https://doi.org/10.5281/zenodo.18273457),
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
The sample files came from the authors'
[Parquet analysis repository at commit 5338fb0](https://github.com/softcite/softcite-extractions-parquet-analysis/tree/5338fb0d57e2f959cabeb1ec5a5792d055acecda/data/softcite-extractions-oa-data/p01_one_percent_random_subset).

To refresh the candidate list from the sample or a larger authorized subset,
install DuckDB in the analysis environment and run
`python tools/build_softcite_candidates.py PATH_TO_SUBSET data/softcite-candidates.csv`.
Update the recorded release and sample revision when changing datasets.
The weekly task processes the checked-in release. New upstream releases are
imported explicitly so the published attribution matches the actual input.

Softcite mention annotations are discovery signals. PFinder checks DOI
metadata, supported educational affiliation, publication type and date, and
usage in separately accessed public sources before adding a record. The
candidate list carries no passages from the Softcite data. Paper cards cite
the dataset separately from the independently verified usage sources.
