# Daily refresh scheduler

This Cloudflare Worker checks the existing `pages.yml` workflow and
dispatches a normal refresh when no queued, running, or successful refresh exists
since 04:00 KST. Push-only deployments do not count as paper refreshes.
Two completed unsuccessful refreshes stop further automatic attempts for the day.
It does not change the RSS service or the paper collector.

Initial deployment has no Cron Triggers. After the GitHub secret is configured,
set `triggers.crons` to `["0 19 * * *", "15 19 * * *", "30 19 * * *"]`
and deploy. These are 04:00, 04:15, 04:30 KST. Cloudflare sends scheduled refresh requests through the GitHub API. GitHub Actions runs the workflow via `workflow_dispatch`.

Create a fine-grained GitHub personal access token for **only**
`angeloyeo/PFinder`, with repository **Actions: Read and write**.
Metadata read permission is automatic. Do not grant Contents write permission.
Choose an expiration date and renew the Cloudflare secret before expiration.

```powershell
$env:Path = "C:\Users\ayeo\.config\devai\bin;" + $env:Path
cd C:\Workspace\BlackLight\PFinder-refresh-timestamp\scheduler
& 'C:\Workspace\BlackLight\MATLABPaperFinder\rss\node_modules\.bin\wrangler.cmd' secret put GITHUB_TOKEN --config wrangler.jsonc
```

Paste the token into Wrangler's hidden prompt, never into chat or source files.
The secret is scoped to `pfinder-scheduler`, not the RSS Worker.
Enable cron only after verifying authenticated run inspection with this secret.
Cloudflare cron updates can take up to 15 minutes to propagate. Check scheduled
invocations and errors in Cloudflare Workers logs; this does not automatically
send Slack, email, or other messages. If collection exceeds the final check time
and later fails, manual inspection is needed. A successful manual publish-only
workflow dispatch also counts as successful here; use manual refresh with
`refresh_data=true` when handling missing daily collection.
