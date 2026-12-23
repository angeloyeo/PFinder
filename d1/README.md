# PFinder D1 migration

The initial import stores the full verified paper record and indexes publication
date, discovery date, university, research field, and product. The existing
snapshot reader validates the CSV against its collection manifest before export.
DOIs are normalized for lookup. Importing the same snapshot again preserves
existing paper records and discovery dates.

## Local preview database

From the repository root, using PowerShell:

```powershell
npm ci --prefix rss
python tools/export_d1.py .cache/d1/papers.sql
python tools/export_d1_search.py .cache/d1/search.sql
$wrangler = './rss/node_modules/.bin/wrangler.cmd'
& $wrangler d1 migrations apply pfinder-preview --local --config d1/wrangler.jsonc --persist-to .cache/d1
& $wrangler d1 execute pfinder-preview --local --config d1/wrangler.jsonc --persist-to .cache/d1 --file .cache/d1/papers.sql
& $wrangler d1 execute pfinder-preview --local --config d1/wrangler.jsonc --persist-to .cache/d1 --file .cache/d1/search.sql
& $wrangler d1 execute pfinder-preview --local --config d1/wrangler.jsonc --persist-to .cache/d1 --command 'SELECT COUNT(*) AS papers, MIN(discovered_at) AS first_discovery, MAX(discovered_at) AS latest_discovery FROM papers'
```

University names in this snapshot are publication affiliations. Research fields
are inferred from paper metadata. Researcher-level queries require author IDs
and author-to-institution links from OpenAlex. The existing Pages and RSS
pipelines continue to use the CSV snapshot during this migration phase.

## Search API preview

The deployed Worker serves the imported snapshot from D1:

- `GET /api/papers` returns matching rows, their total, and six results per page.
- `GET /api/export.csv` exports the same matches in the browser's CSV format.
- `GET /api/university` takes a single `countries` entry, an `account` filter, or both and returns monthly publication and discovery counts and field-level product counts.
- `GET /feed` returns matching papers first discovered in the last 90 days.

Pass the existing filters as URL-encoded JSON in `filters`. The papers
endpoint accepts a one-based `page`. Search and export accept `sort` values
`date_desc`, `date_asc`, `seen_desc`, and `title`.

Compare the Worker against a Pages build from the same imported snapshot:

```powershell
node d1/verify-preview.mjs https://pfinder-d1-preview.angeloyeo.workers.dev _site/data/papers.json
```

The next import or collector integration must update the paper record,
relations, and search projection together before the public site switches to
this API. The preview RSS endpoint is for result comparison. The public RSS
Worker still owns conditional requests, caching, and subscription URLs.
## Scheduled synchronization

After collection and Pages verification, GitHub Actions syncs the committed
snapshot to the D1 preview Worker. The workflow uses the repository secret
`D1_SYNC_TOKEN`, which must match the secret on `pfinder-d1-preview`.
It sends new and changed records by DOI in batches and preserves the stored
first discovery date. Each batch updates paper records, search text, and
relations in one transaction. The checkpoint advances only after all batches
succeed and the paper and search counts agree with the snapshot. If a sync is
interrupted, a retry targeting the same commit can replay only the delta from
the last completed revision. A different target or missing baseline requires
a full replay. Unchanged records skip writes. Removal needs a separate migration.

## Deploying the D1 changes

Pages does not deploy the Worker or apply database migrations. With an
authorized Wrangler session, inspect the pending migrations first. For an
existing installation through 0004, only 0005 should be pending.

```sh
npm ci --prefix rss
rss/node_modules/.bin/wrangler d1 migrations list pfinder-preview --remote --config d1/wrangler.jsonc
rss/node_modules/.bin/wrangler d1 migrations apply pfinder-preview --remote --config d1/wrangler.jsonc
rss/node_modules/.bin/wrangler deploy --config d1/wrangler.jsonc
```

Run Synchronize D1 after deployment. Compare POST batch row counts in the
workflow logs with the D1 dashboard for the same UTC day. These counters
exclude checkpoint operations, final validation, failed requests and public
search traffic. A PATCH failure happens before the first paper batch.
