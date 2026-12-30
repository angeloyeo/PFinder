# PFinder

**Prospect professors with papers.**

PFinder helps you discover research papers, learn about the people behind them, and identify potential collaborators. Search for MATLAB or Simulink evidence in publicly accessible article text and Code Ocean research capsules.

- **Papers** · Read the usage quotation and follow the link to the original paper.
- **Professors and researchers** · Explore authors and university affiliations through their published work. Check university profiles to confirm current faculty roles.
- **Prospects** · Find researchers with shared interests, find corresponding-author emails listed in public sources, and export matching papers for follow-up.

This repository contains the website, paper collection tools, and published dataset.

[Explore PFinder](https://angeloyeo.github.io/PFinder/)

Staff can review evidence of MATLAB or Simulink use and submit decisions for publication. [Staff review setup and local preview](review/README.md)

## Features

- Search titles, authors, universities, and software usage passages.
- Filter by product (MATLAB or Simulink), university affiliation country, application area, publication date, and author role.
- Explore papers from Australia, China, France, Germany, India, Italy, Japan, New Zealand, Singapore, South Korea, Spain, Thailand, the United Kingdom, and the United States.
- Select countries to narrow the university list to schools in those countries.
- Read usage quotations and follow links to the original sources.
- View corresponding-author contact information when listed in public sources.
- Export matching papers as CSV.
- Explore university dashboards with monthly publication and discovery counts, product use by research field, and a university RSS subscription.

The archive is updated through recurring literature searches targeting papers published from January 1, 2021 onward. Filtered RSS support is implemented through a Cloudflare Worker. See [RSS setup](rss/README.md); the subscription button becomes available after the service URL is configured.

Natural language search uses a Cloudflare Worker and Vectorize when configured.
See the [deployment and indexing guide](semantic/README.md).

## Investigating the historical verification queue

For an unresolved DOI, open its country and month under `data/backfill/<country>/<YYYY-MM>.json`.
Look up its canonical `https://doi.org/…` key in `awaiting_history`. The entry gives the
first and latest recorded assignment times in UTC, the latest reason, and a count for each
reason observed in that country and month. Recording starts with the first unresolved
assignment after this feature was deployed. A missing entry means no reason has been
recorded in that checkpoint yet. The entry is removed when the DOI leaves that queue.

Search a collection job's log for `"stage": "awaiting"` to see individual assignments.
The job summary and the merged backfill report in `data/collection.json` count reasons
per assignment. These distinguish a failed metadata request, a lookup interrupted before
its batch, a DOI omitted from the response, an out-of-scope result, a failed full-text
request, a detected access block, insufficient usable text, and text without qualifying
evidence. Waiting for the 24-hour retry interval adds no assignment to these counts.

## J-STAGE review list

Set the repository variable `PFINDER_JSTAGE_REVIEW=true` after confirming that
the intended use meets the J-STAGE terms. Data refreshes then attach a
`jstage-review` artifact with MATLAB and Simulink candidates from the current
and previous year. Review the linked article or its abstract for explicit
usage and affiliations before publishing. DOI registration agencies, including
JaLC where applicable, are obtained from the DOI Foundation registry.

[J-STAGE terms](https://www.jstage.jst.go.jp/static/pages/TermsAndPolicies/ForIndividuals/-char/en)

## Sources and limitations

PFinder archives publicly available paper metadata from sources including OpenAlex and Europe PMC, along with excerpts that mention MATLAB or Simulink. It also records explicit Code Ocean code descriptions, public MATLAB Live Script and Simulink model links, and MATLAB batch commands where available. Capsule records display “Code Ocean · Software capsule” as the publication source. PFinder does not independently verify software use or research findings.

The archive is not a complete list of papers that use MATLAB or Simulink, and its counts do not measure total usage in research. Papers may be missed when authors omit the software name, mentions are not indexed, full text is unavailable, or papers fall outside the collection limits. Coverage varies by country and publication period. Application areas are inferred from titles and abstracts.

Questions or feedback: [Angelo Yeo](mailto:angeloyeo@gmail.com) or [open an issue](https://github.com/angeloyeo/PFinder/issues/new).
