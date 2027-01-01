# PFinder RSS Worker

The Worker reads the recent-discovery snapshot on GitHub Pages and returns RSS for the same
filters used by the search page. It does not collect papers or need a database.
The fixed upstream is configured by `PAGES_URL`; callers cannot choose an upstream URL.

## First deployment (PowerShell)

Install Node.js LTS if `node --version` and `npm --version` are unavailable.
From this repository:

```powershell
cd rss
npm install
npm test
npx wrangler login
npx wrangler deploy --dry-run
npx wrangler deploy
```

Login opens a browser for Cloudflare account authorization. Select a workers.dev
subdomain if prompted. No domain purchase, API token, or GitHub integration is
required for this manual deployment. Review current Free plan limits in Cloudflare.
Wrangler may require account selection if you belong to multiple accounts.

Record the resulting `https://pfinder-rss.<subdomain>.workers.dev` URL. Open
`/feed` on that URL to check the unfiltered RSS response. Then set `rss_url` in
`rss/site-config.json` to the base URL, commit, and publish the Pages build.
Until that value is set, the website's RSS button stays disabled.

## Subscription behavior

The page produces `/feed?filters=<URL-encoded JSON>`. Filters include query,
countries, account, topic, product, from, to, rolling_days, first, corresponding,
and view. Sorting and pagination do not affect subscriptions. The Worker
canonicalizes filters and uses the shared `static/filters.js` matching code.

Items use lowercase DOI GUIDs and `discovered_at` dates. The Pages build publishes
up to the 1,000 newest discoveries from the last seven days in
`data/rss-papers.json`. The Worker applies subscription filters to that file.
The window includes older publications found by backfill.
Initial subscription can show existing items. After an absence of more than
7 days, readers may miss older discoveries. Metadata changes preserve item IDs;
individual readers control notifications and can still highlight changed content.
Fixed publication end dates remain fixed; rolling and recent views advance in UTC.

Snapshots and RSS responses can each be cached for 15 minutes, so propagation
can take approximately 30 minutes after Pages publication, plus reader polling.
Unavailable snapshots return HTTP 503, not an empty successful feed. ETags support
conditional requests. Dates and filter changes can change the feed even when the
underlying dataset is unchanged.

Deploy again only when Worker or shared filter code changes. Daily paper updates
need only the existing GitHub Actions collection and Pages publication. Cloudflare
deployment is deliberately manual for the first version.

## Checks

`npm test` uses Node's built-in test runner with mocked snapshot requests.
`npx wrangler deploy --dry-run` verifies the Cloudflare bundle without publishing.
After deployment, verify a filtered URL in a real RSS reader and verify a newly
collected matching DOI appears once after the cache window. Runtime usage and
memory limits must be monitored as the archive and subscriber count grow.
