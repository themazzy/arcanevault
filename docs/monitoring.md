# Monitoring and alerts

Everything here is free-tier and ends in an email to the owner. Three layers,
because each one misses things the others catch:

| Layer | Catches | Cadence | Where |
|---|---|---|---|
| UptimeRobot | Site down from outside (incl. Cloudflare 526/52x) | every 5 min | uptimerobot.com |
| Cloudflare notifications | HTTP DDoS attacks mitigated, Universal SSL cert problems | as they happen | Cloudflare → Notifications |
| Health Check workflow | Everything below | hourly + one daily run | `.github/workflows/health-check.yml` |

GitHub starts scheduled workflows late (the 03:20 price sync has started as late
as 19:50) and occasionally skips them, which is why the site-down check does not
rely on Actions alone.

## Health Check workflow

`scripts/health-check.mjs` gathers the facts, `scripts/lib/health-core.mjs`
decides what is broken (tested in `src/lib/healthCheck.test.js`). A failed run is
the alert: GitHub emails the owner of a scheduled workflow when its run fails.

**Critical — fails every hourly run until fixed:**
- `https://deckloom.app/` not 200, or its `assets/index-*.js` entry bundle not loading
- `/sw.js` not answering
- Edge cert (Cloudflare) untrusted or under 7 days left; origin (GitHub Pages,
  checked on the Pages IPs directly) refusing the TLS handshake. Under SSL mode
  Full any origin cert is accepted, and Pages currently serves GitHub's shared
  `*.github.io` cert for deckloom.app, which is reported as info only. A
  deckloom.app origin cert, if one appears, is graded like the edge cert.
- `/api/decklist/<zero uuid>` not answering the Worker's own `deck not found` 404
  (Pages 404 = Worker route gone, 502 = Worker can't reach Supabase)
- Supabase `/auth/v1/health` down, or email / Google / Discord sign-in disabled,
  or signups disabled
- `monitoring_status()` RPC failing (REST or DB down, service key wrong)
- Database at or above 475 MB (read-only at 500)

**Warning — logged hourly, fails only the 07:47 UTC run (one email a day):**
- Edge cert under 21 days left (renewal should have happened at ~30)
- `/sw.js` served as a Cloudflare cache HIT (bypass rule removed)
- Database at or above 450 MB
- pg_cron run not succeeded in the last 25 h, or an active job overdue
- `card_prices` older than yesterday, `card_price_moves` older than 2 days
- A daily write-quota bucket at ≥ 80 % of its limit (spam/abuse on a public write path)
- More than 25 signups in 24 h (signup spam; the busiest real day was 5)
- Failed pg_net calls to `send-push`
- Card price sync, price movers, DB backup, Commander precon sync without a success in 40 h; oracle sync in 8.5 days

Cloudflare challenges GitHub's runners on HTML pages (`cf-mitigated: challenge`),
so when that happens the homepage is read from the origin directly and the entry
bundle through Cloudflare; the edge HTML path is UptimeRobot's job.

Every probe is retried once after 20 s, so a single runner network blip does not
send mail. Run it by hand from Actions → Health Check → Run workflow (a manual run
counts as the daily run, so it shows warnings as failures).

Logs of this public repo are public: the script prints only aggregates (sizes,
job names, counts), never user ids or row contents.

The DB side is `public.monitoring_status()`
(`supabase/migrations/20261212113633_monitoring_status.sql`), service_role only.

## One-time setup (dashboard, owner only)

**GitHub email for failed runs** — github.com → Settings → Notifications →
System → Actions: tick **Email** and **Only notify for failed workflows**.
Scheduled-run emails go to whoever last edited the workflow's `cron:` lines.

**UptimeRobot** (free: 50 monitors, 5-min checks, email alerts)
1. Sign up at uptimerobot.com with the owner email.
2. New monitor → **Keyword** → URL `https://deckloom.app/`, keyword `DeckLoom`,
   alert when keyword *not exists*. Name it "deckloom.app".
3. New monitor → **HTTP(s)** → `https://deckloom.app/sets` (a prerendered page served
   by Pages through Cloudflare).
4. Alert contact: the default email contact is created at signup; make sure both
   monitors use it.
5. If a monitor shows down with a 403 while the site works in a browser, Cloudflare
   is challenging UptimeRobot: Security → WAF → Custom rules → *Skip* for
   `cf.client.bot` (known bots) or UptimeRobot's user agent.

**Cloudflare** — dash.cloudflare.com → (account) → **Notifications** → Add:
1. **HTTP DDoS Attack Alert** → zone deckloom.app → email.
2. **Universal SSL Alert** → zone deckloom.app → email.

Origin error rate, traffic anomaly and health-check alerts are not on the free plan;
the Health Check workflow probes the origin directly instead.

**Supabase** — the free plan has no configurable usage alerts, so DB size, cron
and auth are covered by the workflow. Optionally subscribe to status.supabase.com
for platform incidents.

## When an email arrives

Open the failed run: the job summary lists every check with its finding. The
outage-diagnosis commands are in CLAUDE.md → Deployment.
