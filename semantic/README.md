# PFinder natural language search

GitHub Pages hosts the search interface and the paper archive. The semantic
Worker embeds submitted phrases using Workers AI and ranks papers with
Vectorize. The browser displays the existing paper cards. Each query retrieves
up to 50 candidates. Vectorize applies publication date, product, and country
filters when the country combinations fit in the request. The browser applies
the full paper and researcher filters to those candidates and preserves
relevance order. Semantic CSV exports include the filtered ranked results.
RSS subscriptions are available in keyword mode.

## First deployment

Use the same Cloudflare account as the PFinder RSS Worker. From the repository
root in PowerShell:

```powershell
npx --yes wrangler@4.176.2 login --device
npx --yes wrangler@4.176.2 vectorize create pfinder-papers-bge-m3 --dimensions=1024 --metric=cosine
npx --yes wrangler@4.176.2 vectorize create-metadata-index pfinder-papers-bge-m3 --property-name=published --type=string
npx --yes wrangler@4.176.2 vectorize create-metadata-index pfinder-papers-bge-m3 --property-name=matlab --type=boolean
npx --yes wrangler@4.176.2 vectorize create-metadata-index pfinder-papers-bge-m3 --property-name=simulink --type=boolean
npx --yes wrangler@4.176.2 vectorize create-metadata-index pfinder-papers-bge-m3 --property-name=countries --type=string
npx --yes wrangler@4.176.2 deploy --config semantic/wrangler.jsonc
```

Create the metadata indexes before importing papers. Use an account-scoped
Cloudflare API token with Workers AI Read, Workers AI Edit, and Vectorize Write
for synchronization.
Set `CLOUDFLARE_ACCOUNT_ID` and `PFINDER_VECTORIZE_TOKEN` in your shell and run
`node semantic/sync.mjs` to index the live Pages snapshot. The sync embeds
only new or changed index entries, waits for them to be visible, then removes
obsolete entries. Only public paper titles, available abstracts, fields and
usage excerpts are sent to Workers AI during indexing.

Set the GitHub Actions repository variables `CLOUDFLARE_ACCOUNT_ID` and
`PFINDER_SEMANTIC_URL` (the deployed Worker's HTTPS base URL) and repository
secret `PFINDER_VECTORIZE_TOKEN` before merging. Natural language search is
paused by default. To resume the search control and the post-publication
Vectorize sync, set the repository variable `PFINDER_ENABLE_SEMANTIC_SEARCH`
to `true` and rebuild the site. Local test builds use the same environment
variables.

After deployment, submit a Korean and an English research phrase on Pages.
Check that the returned paper cards match the topic and that the product,
country and publication date filters work. Verify the original keyword search
and RSS flow with natural language search switched off.
