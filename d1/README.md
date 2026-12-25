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

The Synchronize D1 workflow runs daily at 00:17 UTC (09:17 Korea time)
and can also be dispatched manually. It uses the latest committed snapshot.
Pages builds publish a separate D1 revision based on the last commit that
changed the CSV or search projection. UI and collection-progress changes
leave that revision unchanged. If D1 already has it, the daily run reads
only the checkpoint and skips the paper counts and writes.

The workflow uses the repository secret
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

## Optional trigram search acceleration

The existing `instr()` substring match remains authoritative. Migration 0006
adds a case-sensitive trigram FTS5 external-content index over the existing
lowercased search projection, with triggers for changed text, inserts and
deletes. The Worker can use this index to narrow candidates for simple ASCII
tokens of at least three characters before applying the existing matcher.
The Worker probes for a 513th candidate in the same round trip as the
snapshot check. It uses the index for up to 512 candidates and the original
scan for broader queries. Short, punctuation-containing and non-ASCII tokens
keep the original matcher.
Ranking, date and affiliation filters, page counts, CSV order and revision
checks remain unchanged. The feed still uses its existing rowid iteration.

**Rollout is opt-in:** first build and benchmark a local or disposable D1
preview. Applying migration 0006 to an existing database rebuilds the entire
FTS index; its storage and writes count toward D1 limits. Confirm capacity,
migration completion, index freshness and actual `rows_read`/`rows_written`
with representative queries before scheduling a remote migration. Don't assume
ordinary SQLite measurements establish Cloudflare quota savings. The migration
requires a maintenance window if rebuilding the index would compete with sync.

After the migration succeeds, enable the Worker binding/variable
`PFINDER_TRIGRAM_SEARCH=true`. The default is the original search, even if the
migration has already run. To roll back query behavior, remove that variable
or set it to `false`; the index will still be maintained, so decide separately
whether to retain it for a future rollout. Never enable the binding on a
database that hasn't completed the migration. Run `node --test d1/test/*.test.mjs`
locally, then compare the same snapshot against the Pages verifier in preview
before considering enabling it on the public site.

For enabled natural-language search, Pages also generates a compact
`data/semantic-scope.json` tied to the snapshot revision. The client uses
the same structured filters and computes the same eligible DOI and country
sets before Vectorize ranking. Search fetches the six visible records from
`/api/semantic-papers` in one request. CSV export fetches all ranked matches
in batches of ten. Both paths require the matching snapshot revision.
If the scope is absent or stale, the endpoint is unavailable, or another
feature already loaded the full archive, the existing archive path is used.
Researcher-group filtering continues to use the full archive. Deploy the
Worker and Pages independently in either order; older combinations remain
compatible through fallback. Vector search recall and ranking are unchanged.
