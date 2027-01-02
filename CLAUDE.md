# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

---

## ⚠️ Do Not OverUse Subagents

Only spawn subagents (Agent tool) when necessary for this project. Try to perform research, searches, and edits directly in the main conversation. Subagents waste tokens.

---

## ⚠️ Handling Ambiguous Instructions — READ THIS FIRST

**This is the highest-priority rule in this file.**

When a prompt contains requirements that could be interpreted in more than one meaningful way, **stop immediately and ask the user to choose** before writing any code. Present the ambiguous points as a numbered list with brief trade-off notes for each option.

**Do not:**
- Guess or pick the "most likely" interpretation
- Start coding and ask mid-way through
- Assume you understand scope without confirming

**Do:**
- Ask upfront, before any code is written
- Present concrete options (not open-ended questions)
- Include trade-offs so the user can make an informed choice

The cost of a 30-second clarification is always lower than building the wrong thing. When in doubt, ask.

---

## Project Overview

**DeckLoom** is a personal Magic: The Gathering collection tracker hosted at **https://deckloom.app/** (served via GitHub Pages with a custom domain). Users catalog owned cards, organise them into binders/decks/wishlists, track prices and P&L, build decks, scan cards with the camera, view collection analytics, manage tournaments, and trade cards. Also packaged as a native Android app via Capacitor.

**Stack:** React 19 + Vite + Supabase + IndexedDB + TanStack React Query

---

## Commands

```bash
npm run dev       # Start Vite dev server (http://localhost:5173) with API proxies
npm run build     # Production build → dist/
npm run preview   # Preview production build locally
npm test          # Run the Vitest suite once
npm run lint      # ESLint over src/ and cloudflare/
```

Vitest is the test runner. ESLint covers `src/` and `cloudflare/`; Vite's dev server also
surfaces JSX/import errors on save. See [AGENTS.md](AGENTS.md) for the lint baseline and the
React Compiler decision.

---

## Environment

Copy `.env.example` to `.env` and fill in:

```
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_ANON_KEY=your-anon-key
```

`VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are required at startup; the app will fail silently without them.

---

## Deployment — GitHub Pages (custom domain) + Android (Capacitor)

The web app is deployed to **https://deckloom.app/** via GitHub Actions (`.github/workflows/deploy.yml`). The Android APK is built by `.github/workflows/build-android.yml` (runs `npm ci` → `vite build` → `cap sync android` → Gradle).

### Critical GitHub Pages files — do not remove or modify without care:

| File | Purpose |
|---|---|
| `public/404.html` | Catches 404s from direct URL access; encodes the path as a query param and redirects to `index.html`. Auto-detects custom domain vs `*.github.io` subpath via `pathSegmentsToKeep`. |
| `index.html` (redirect script) | Decodes the query param from `404.html` and restores the correct route via `history.replaceState` |
| `public/CNAME` | Contains `deckloom.app`; Vite copies it to `dist/`, so every deploy reasserts the custom domain. The Actions deploy (`actions/deploy-pages@v4`) reads the domain from repo Settings → Pages, but an artifact without a CNAME can clear that setting — and no custom domain means no TLS cert renewal. This file was missing until 2026-07-28 |
| `vite.config.js` | `base: '/'` — assets serve from root (custom domain), not a subpath |

`BrowserRouter` in `src/App.jsx` uses the default basename (`/`); do **not** add `basename="/arcanevault"` back — it's a legacy artifact from the old `themazzy.github.io/arcanevault/` URL.

### Cloudflare SSL/TLS mode must stay "Full" — never "Full (strict)"

DNS for `deckloom.app` is proxied through Cloudflare, with GitHub Pages as the origin. The origin's Let's Encrypt cert is renewed by GitHub via an HTTP-01 ACME challenge served at `/.well-known/acme-challenge/` **on the origin**.

**As of 2026-12-12 the origin serves no deckloom.app cert at all**: the Health Check's direct TLS probe of the Pages IPs with SNI `deckloom.app` gets GitHub's shared `*.github.io` certificate. Full accepts that, so visitors are unaffected — but it means Full (strict) would 526 immediately, not only on a renewal deadlock.

**Full (strict) deadlocks this.** Strict refuses to connect to an origin whose cert is expired — including for the challenge path — so the cert can never be renewed, so strict keeps refusing. It does not recover on its own. This happened on 2026-07-27: the cert expired at 20:34 UTC and every visitor got **526 Origin SSL Certificate Invalid** for ~20 hours until the mode was switched to Full.

Only return to strict if an uptime monitor exists, or the same deadlock recurs every ~90 days. The risk of Full here is low: the Cloudflare→origin leg carries only the public static bundle — all authenticated traffic goes browser→Supabase over a separate TLS connection that never touches Pages. Browser→Cloudflare TLS is unaffected either way.

Diagnosing a suspected outage:
```bash
curl -sI https://deckloom.app/                       # 526 = origin cert rejected
echo | openssl s_client -connect 185.199.108.153:443 -servername deckloom.app \
  | openssl x509 -noout -dates                       # origin cert validity
```
Cloudflare → Analytics & Logs shows the error-status breakdown. Ignore the constant scanner noise there (`/.git/HEAD`, `/docker-compose.yaml`, `/kube/config`, `/wp-json/*` — bots probing for leaked secrets); it inflates the error rate but is not user traffic. The durable fix for this whole failure class is moving the origin to Cloudflare Pages, so edge and origin are the same provider and there is no cross-company cert handshake.

### `/sw.js` must bypass the Cloudflare cache — or deploys land hours late

Cloudflare caches by **file extension**, and `sw.js` is a `.js` file, so it is swept up with the hashed bundles: edge-cached and re-stamped with the 4-hour Browser Cache TTL. That is right for `assets/*.js` (immutable, content-hashed names) and wrong for the one file whose entire job is to announce that a new deploy exists.

```
/ , /index.html, /404.html, /CNAME   max-age=600     cf-cache-status: DYNAMIC
/sw.js, /assets/*.js, /favicon.ico   max-age=14400   cf-cache-status: HIT
```

GitHub Pages sends `max-age=600` on everything; the 14400 is Cloudflare rewriting it on assets it decided to cache. Pages cannot set response headers, so this can only be fixed at the edge.

**This stalls the whole app, not just the service worker.** The old SW precaches the app shell and answers navigations from its own cache, so a fresh `index.html` at the edge never reaches the user — the only thing that breaks the loop is the browser fetching a *new* `sw.js`, and that request gets a Cloudflare edge HIT of the old one. On 2026-08-11 a deploy took ~65 minutes to become visible: GitHub's own Fastly cache (~10 min), then Cloudflare's per-POP copy with no purge on deploy (`deploy.yml` has no purge step), then `startServiceWorkerUpdateChecks` only forcing `registration.update()` every 20 min (`src/lib/swUpdate.js`). Hard-reloading does not help: the Builder chunk is a dynamic import fetched after load, so it goes through the SW rather than the bypassed navigation.

The fix is a Cloudflare **Cache Rule** — Caching → Cache Rules → *If* `URI Path equals /sw.js` → *Cache eligibility: Bypass cache*. **In place since 2026-08-11**, which is why `/sw.js` now answers `max-age=600` / `cf-cache-status: DYNAMIC` while `assets/*.js` stays a cached `HIT`. Symptom that it was removed: a deploy succeeds in Actions, `curl -sI https://deckloom.app/` shows the new `last-modified`, the deployed chunk provably contains the new code, and users still see the old build.

It cannot be applied from this repo: wrangler has no cache-rules command, and its OAuth token is scoped `zone (read)`. Dashboard or a zone-write API token only.

Deploys are still not instant — GitHub's Fastly cache holds the shell ~10 min, and an already-open tab waits up to 20 min for `startServiceWorkerUpdateChecks` to poll. A fresh navigation after that window picks it up immediately.

Verifying a deploy actually reached the browser, without trusting the Actions badge:
```bash
curl -sI https://deckloom.app/sw.js | grep -iE 'cache-control|cf-cache-status'   # want: DYNAMIC / BYPASS
curl -s https://deckloom.app/ | grep -oE 'assets/index-[^"]+\.js'                # entry bundle for the live HTML
curl -s https://deckloom.app/sw.js | grep -oE '"assets/[^"]+\.js"'               # every precached chunk, by name
curl -s https://deckloom.app/assets/<chunk>.js | grep -c '<a string you just added>'
```

Moving the origin to Cloudflare Pages retires this too: a `_headers` file sets `/sw.js` → `Cache-Control: no-cache` directly, with no dashboard rule and no cross-provider cache chain.

### Supabase Preview check — a migration file's version must be the version production recorded

The Supabase GitHub integration posts a **Supabase Preview** check on every push to `main`. It
compares `supabase_migrations.schema_migrations` with the files in `supabase/migrations/` and
fails with *"Remote migration versions not found in local migrations directory"* when production
has a version no file carries. From July to 2026-12-16 it failed on every push: 53 migrations had
been applied through the MCP (which stamps the apply time as the version) but committed under
hand-picked round versions, and 11 were never committed at all. The files were renamed to the
recorded versions and the missing ones recovered verbatim from `schema_migrations.statements`.

- Name a migration file with the version production records for it. If it was applied with the
  MCP or `supabase db push`, read the version back (`list_migrations`) and rename the file before
  committing. If Jan runs it in the SQL Editor, the `schema_migrations` insert must use the file's
  version.
- **Deploy to production is on** (Jan kept it on, 2026-12-16). A local file with no production
  row is a **pending** migration, and the next push to `main` applies it — irreversibly, with no
  CI gate. **Never commit a migration file to `main` before Jan has approved applying it.** Every
  push also redeploys the Edge Functions declared in `supabase/config.toml` (stripe-create-checkout,
  stripe-webhook, admin-update-user-settings, send-push) from the repo, so those ship with a push;
  the other functions still deploy by hand. One-off data repairs live in `supabase/data-repairs/`,
  not in `migrations/`, so they are never re-run.
- `npm run check:migrations` is the same comparison run locally.

### Search engines — public pages are prerendered, because Pages 404s everything else

GitHub Pages has no SPA fallback: a URL with no file behind it is answered by `public/404.html`
**with HTTP 404**, then JS-redirected. Browsers never notice; search engines read the status and
drop the page. Until 2026-11-04 the homepage was the only indexable URL on the site, and every
route also shipped the homepage's hard-coded canonical, declaring itself a duplicate of `/`.

- `src/lib/seoRoutes.js` → `PUBLIC_PAGES` is the one list of indexable pages (`/`, `/sets`, the
  five legal pages) with each page's title and description. **Add a public page there, not in
  `index.html`.**
- The `deckloom-seo-pages` plugin (`vite.config.js`) writes `dist/<path>.html` per page from the
  built `index.html`, with title, description, canonical and og/twitter text swapped in, and emits
  `sitemap.xml` from the same list. It is `sets.html`, **not** `sets/index.html`: Pages serves
  `/sets` from `sets.html` directly, but 301s a directory to its trailing-slash form. A tag the
  plugin can't find fails the build rather than shipping the homepage's head.
- `404.html` and the redirect script still catch every route without a file — including
  `/sets/:code`, which is dynamic and so still answers 404 to a crawler. Serving those with a 200
  would mean a worker route on `/sets/*`; not done yet.
- `RouteHeadSync` (`App.jsx`) re-applies title/description/canonical on every client navigation;
  a page that computes its own title (`SetSpoiler`) sets it in its own effect, which runs later.
- The homepage's JSON-LD (`WebApplication` + `Organization`) lives in `index.html`; the plugin
  strips it from the other pages.
- `public/robots.txt` disallows the signed-in app's paths (crawlers only ever see the login page
  there) and `/?/` (the 404 redirect's intermediate URL). A test fails if a rule would block a
  public page. Cloudflare's managed content-signals block may be prepended at the edge.
- `public/llms.txt` is a plain description of the app and its public URLs.

### Email links

`src/components/Auth.jsx` passes `emailRedirectTo: 'https://deckloom.app/'` in `signUp()` to ensure Supabase confirmation emails link to prod, not localhost. Production-URL helpers live in `src/lib/publicUrl.js` (`getPublicBaseUrl()`, `getPublicAppUrl(path)`) — always use those instead of hardcoding `deckloom.app`.

### Native OAuth (Capacitor)

Social login under Capacitor cannot use the web `redirectTo` (the browser would land on `deckloom.app` and the app would never see the session). Instead:

- Supabase client uses `flowType: 'pkce'` (`src/lib/supabase.js`).
- `src/lib/nativeAuth.js` exposes `openNativeOAuth(provider)` which calls `signInWithOAuth({ redirectTo: 'deckloom://auth/callback', skipBrowserRedirect: true })`, then opens the URL via `@capacitor/browser`.
- `registerNativeAuthDeepLinkHandler()` (registered in `src/main.jsx`) listens for `App.appUrlOpen` and calls `sb.auth.exchangeCodeForSession(url)` when the OS routes the `deckloom://auth/callback?code=…` deep link back into the app, then closes the in-app browser.
- `android/app/src/main/AndroidManifest.xml` declares an `<intent-filter>` for `android:scheme="deckloom"` `android:host="auth"`. The deep-link URL must also be on the Supabase Auth → Redirect URLs allow-list.
- iOS is not yet shipped; when it is, mirror the scheme in `ios/App/App/Info.plist` (`CFBundleURLTypes`).

`isNativeApp()` from `src/lib/nativeAuth.js` is the canonical check for "running under Capacitor" in auth flows.

### Install suggestion on phone browsers

`components/InstallAppPrompt.jsx` (lazy-loaded by `Layout` on phone browsers only, never under Capacitor) shows a bottom card 4 s after load to iPhone and Android **phones** using the website in a browser — not tablets, not an installed web app (`display-mode: standalone` / `navigator.standalone`), not the Android app. Rules in `src/lib/installPrompt.js` (`pickInstallOffer`, tested):

- **Android**: Chrome's own install dialog for the web app, via a `beforeinstallprompt` event captured from `main.jsx` before React renders (the event fires once, early), with a note that a standalone Android app is on its way and, once `ANDROID_APK_URL` is filled in, a link to it. With no install event the APK link alone is offered; with neither, **no popup** — one that leads nowhere is worse than none.
- **iPhone**: `IOS_APP_URL` if filled in, else "Share → Add to Home Screen" steps. iOS has no install API.
- **APK hosting**: `build-android.yml` uploads each main build to the `deckloom-downloads` R2 bucket, served at the fixed URL `https://download.deckloom.app/DeckLoom.apk` (the APK is ~86 MB, past the 25 MiB file limit of Workers static assets and Pages; R2 free tier: 10 GB stored, 10M reads/month, no egress fee). Secrets: `CLOUDFLARE_R2_TOKEN` (R2 Object Read & Write on that bucket only) and `CLOUDFLARE_ACCOUNT_ID`. **It uploads only when `ANDROID_DEBUG_KEYSTORE` is set** — without it every build has a fresh key (builds 914 and 915 differ) and an update would need an uninstall that wipes local data. Live since build 918 (2026-12-31, cert SHA-256 `5be79a99…`), and `ANDROID_APK_URL` points at it. Keep it only while every build is signed with that key; clear it if the key is ever lost. A Play Store listing later needs a real release key, which is another one-time uninstall.
- No iPhone app or store listing exists (2026-12-31); `IOS_APP_URL` is empty.
- **Every Android entry opens `/android` first** (`pages/AndroidApp.jsx`, a public prerendered page; Jan, 2027-01-02): what the beta is and what the app adds, then the download. The phone menu shows **Android App (Beta)** in Android phone browsers and the installed web app, the desktop account menu shows it everywhere outside the app (the page shows a QR code that opens `/android` on a phone), and the popup's APK links go there too. Inside the Android app the entry appears only as **Update the App** when a newer build is out.
- **Update notice in the Android app** (`components/AppUpdateNotice.jsx`, lazy, Android app only; `src/lib/androidUpdate.js`): `build-android.yml` uploads `latest.json` (`{ build, native_hash, uploaded_build, sha, url, published_at }`, `max-age=60`) beside the APK, after it. **`build` moves only when the native side changed** (`android/`, `capacitor.config.json`, `public/runners`, `@capacitor/*` versions, hashed as `native_hash`): every push to `src/**` rebuilds the APK, but the app runs the live web bundle, so announcing each rebuild would nag after every deploy. The previous file is read through the R2 API, not the public URL, because Cloudflare can challenge GitHub's runners. The app fetches it with `CapacitorHttp` (no CORS needed) 5 s after start and every 6 h, compares `App.getInfo().build` (the versionCode, i.e. the run number) and shows a small **Update available** card (Jan, 2027-01-02: short, and only when an APK update is actually needed) whose *Update* downloads the APK; *Later* hides it for that build for 3 days. A manual run of the workflow with `announce_build` pins the announced build: run 931 announced itself because 930's file predated `native_hash`, so it was re-pinned to 918 (no native change since). Only a `download.deckloom.app` URL is accepted. Builds before 918 (`FIRST_SHARED_KEY_BUILD`) were signed with throwaway keys, so `/android` tells them to uninstall first. Web-only: it reaches every installed APK with a deploy.
- **Monitoring** (Admin → **Android App**; `src/lib/androidAppStats.js`, migration `20270102130000_android_app_monitoring.sql`; Jan chose *accounts, builds and totals*): a Download tap on `/android` calls `record_android_download(source)` (per-day signed-in/signed-out counter, plus one row per signed-in account), and the app calls `record_android_app_open(build)` at most once a day per build (one row per account: build, first/last seen, days seen). `admin_android_app_summary(days)` checks `admin_users` itself and returns totals, a zero-filled daily series, builds in use and both account lists with email/nickname. Clients have no table access; rows cascade with the account. Disclosed on `/privacy` and in `docs/records-of-processing.md` §1.8a. Fire-and-forget: a failed call never blocks a download or an app start.
- Closing snoozes it for 14 days (`av_install_prompt_snoozed_until`); an accepted install or `appinstalled` stops it for good. `FeedbackNudge` is held back while the card shows, since both use the bottom corner.
- `public/site.webmanifest` carries `start_url`/`scope` `/` so Chrome treats the site as installable.

### Social share previews (Open Graph) — `deckloom-og` Cloudflare Worker

Deck share links are the direct `https://deckloom.app/d/<id>` URL (built via `getPublicAppUrl` in `src/lib/publicUrl.js`). Rich previews for link crawlers are served by a **Cloudflare Worker** (`cloudflare/og-worker/`) routed at `deckloom.app/d/*` — the domain's DNS is on Cloudflare, so the worker runs on the branded URL itself:

- **Crawler UA** (`isCrawler` in `og.js`) → 200 `text/html` with deck-specific `og:`/`twitter:` tags + commander/key-card `art_crop` image. No redirect in the HTML — it's served at the canonical URL, a redirect would loop.
- **Everyone else** → transparent `fetch(request)` pass-through to the GitHub Pages SPA. Removing the worker degrades gracefully to generic previews.
- Deck metadata comes from the `get_deck_og_meta(uuid)` SECURITY DEFINER RPC, which **returns null for any non-public deck** — private decks never leak.
- Deployed manually via `wrangler deploy` (see `cloudflare/og-worker/README.md`); requires the Cloudflare DNS records to be **Proxied** (orange cloud) and SSL mode **Full**.
- Pure helpers in `og.js` are unit-tested in `src/lib/ogWorker.test.js`.
- The worker also serves a **raw decklist endpoint** `deckloom.app/api/decklist/<deck-id>.txt` (`.txt` optional) for third-party integrations (e.g. Tabletop Simulator importers) that can't run the SPA's JS: plain `1 Sol Ring` lines + `// Sideboard` / `// Commander` sections, maybeboard omitted, same-name printings merged. Backed by the public-gated `get_deck_cards_for_view` RPC — private/unknown decks 404. Pure helpers in `decklist.js`, tested in `src/lib/decklistWorker.test.js`.
- History: a previous `og-deck` Supabase Edge Function did the same job but made share links point at `*.supabase.co` (ugly, plus the Edge Runtime forces `Content-Type: text/plain` on the shared domain). It was removed 2026-06 and replaced by this worker.

---

## Architecture

### Data Flow — IDB-Cached, Network-Synced

The core principle: **Supabase is the authoritative source; IDB is a read cache that seeds an instant first render.** The app is **not** offline-first — reads require connectivity. Fetchers call `assertOnline()` and throw `createOfflineError()` when `navigator.onLine` is false. (Offline-first reads were dropped deliberately: a warm local cache caused stale-data and multi-device coherency problems.)

```
User action
  → write to Supabase (authoritative source)
  → IDB seeds the next load's first paint from the last sync
  → reads re-fetch from Supabase (network required) and write through to IDB
```

- `src/lib/db.js` — All IndexedDB access. Use `getLocalCards(userId)`, `getLocalFolders(userId)`, `getAllLocalFolderCards(folderIds)` for reads. `replaceLocalFolderCards(folderIds, rows)` is the bulk-reconcile helper. IDB is the first-paint cache, not an offline store — a real fetch still follows.
- `src/lib/supabase.js` — Exports the `sb` singleton. Authoritative for all cloud reads/writes plus auth.
- `src/lib/scryfall.js` — Scryfall metadata/art cache. `getInstantCache()` returns in-memory map (null if cold); always guard with `sfMap || {}`.

**Owned-card sync:** `syncOwnedCards(userId)` in `src/lib/collectionFetchers.js` persists the per-user IDB cursor `cards_synced_at:<userId>`. The first sync loads the full `owned_cards_view`; later syncs fetch only rows with a newer `updated_at`, then compare against a cheap ID-only `cards` query to catch hard deletes. Preserve this cursor and delete-detection behavior when changing card sync.

**Never `putCards`/`putFolders` a partial projection.** Those are whole-record puts, and the cursor sync never rewrites a row whose `updated_at` hasn't moved, so a projection written over a full cached card (no `condition`, `language`, `purchase_price`) stayed that way — which is what the deck placement snapshot did until 2026-12. Scoped reads merge instead: `mergeCardsIfPresent` (cached ids only) and `mergeFolders` in `db.js`. Each incremental sync also refetches up to `CARD_REPAIR_LIMIT` (2000) cached rows missing one of those keys, by id, without moving the cursor (`isIncompleteCachedCard`).

**React Query layer:** Collection data loading is migrated to **TanStack React Query** (`@tanstack/react-query`). The `queryClient` is in `src/lib/queryClient.js` (staleTime 5 min, gcTime 30 min, networkMode `offlineFirst`). On startup, `hydrateCollectionQueriesFromIdb()` from `src/lib/idbQueryBridge.js` seeds the cache from IDB so the first render is instant. Query keys: `['cards', userId]`, `['folders', userId]`. Pages that previously read IDB directly may now use `useQuery` hooks backed by `src/lib/collectionFetchers.js`.

**Key gotcha:** Never use Supabase's nested `select('folder_cards(cards(*))')` — it requires FK relationships configured in PostgREST and silently returns empty. Always do flat queries and join in memory.

### Public write bounds — the 500 MB cap is a security boundary

The free plan turns the database read-only past 500 MB, and the anon key is public, so anything the API accepts without limit is a way to take the app offline. Since 2026-10-11 (`20261011143421_bound_public_writes*.sql`) every public write path is bounded twice:

- **Size CHECKs** on the free-text/jsonb columns of `feedback`, `account_deletion_requests`, `trade_proposals`, `folders`, `user_settings` and `card_prints`, each set at >= 10x the largest production value. A new user-writable text or jsonb column needs one too.
- **Daily row quotas** from one statement-level trigger, `private.enforce_daily_insert_quota(bucket, per_user, anon_total)`, counted in `private.write_quota` and pruned by the `daily-write-quota-prune` cron job. The role is read from `request.jwt.claims`, **not** `current_user` — a SECURITY DEFINER RPC such as `propose_trade` runs as its owner, and a `current_user` check would silently exempt it. service_role (the sync scripts) and pg_cron are never counted. Signed-out callers share one global allowance. A quota hit raises errcode `54000`.
- **`card_prints` image URLs must be on `cards.scryfall.io` and contain the row's own `scryfall_id`** (or be Scryfall's `errors.scryfall.com` placeholder), card_faces included. Clients still insert prints through `ensureCardPrints`; this is what stops an inserted row from showing an arbitrary image in other users' search and art picker.
- The `assets` bucket takes `image/*` up to 8 MB, at most 20 files per account (enforced in the upload policy).

`admin-delete-account` takes the email to match feedback by from `auth.admin.getUserById`, never from the request row — the requester types that field, and RLS does not pin it.

### Group Folders

Folders whose description JSON contains `"isGroup": true` are organisational group containers, not placement folders. `isGroupFolder(folder)` (exported from `src/lib/collectionFetchers.js`) identifies them. Group folders must be excluded from `folder_cards` queries, placement writes, and allocation logic.

### Pricing

- Shared market prices live in Supabase `card_prices` with `today` + `yesterday` retention.
- Client pages that show collection values should load prices through `src/lib/sharedCardPrices.js`.

- **Three selectable sources** (`PRICE_SOURCES` in `scryfall.js`): Cardmarket trend (EUR) and TCGplayer market (USD) from Scryfall's bulk export, plus **Card Kingdom retail (USD) from MTGJSON's daily `AllPricesToday`** (MIT licensed, credited on `/credits`). The 03:20 price sync streams it into `card_prices`; MTGJSON builds ~14:00 UTC, so it runs about a day behind. **Cardsphere is wired end to end (columns, sync, `priceColumns`, card detail row) but not selectable**: the first run (2026-12-07) found Card Kingdom on 81k printings and Cardsphere on zero, likely because MTGJSON sourced it through MultiverseBridge, removed in v5.3.0. If `price_regular_usd_cs` ever fills, re-add it to `PRICE_SOURCES`, `PRICE_FIELDS` and `HISTORY_SOURCES`. The same pass stores Card Kingdom buylist and MTGO `tix` for card detail's side-by-side Prices tab only. MTGJSON ids map to Scryfall ids through `scripts/lib/mtgjson-ids.mjs` and a TSV cached by both price workflows. If MTGJSON is down, the run still writes Scryfall prices, leaves the MTGJSON columns null and exits red.
- **`src/lib/priceColumns.js` is the one map from a `card_prices` column to a `prices` key** (`usd_ck`, `usd_cs`, `usd_ck_buy`, `tix`…). Add a column there; `PRICE_SOURCES` and filterCore's `PRICE_FIELDS` name the keys, and a test fails if they disagree. A card fetched straight from Scryfall has no `usd_ck`/`usd_cs`, so those sources price it "—". Card detail keeps the overlay's prices under a live Scryfall fetch for the same printing.
- Price alerts and Stats "Value over time" only know EUR and USD: Card Kingdom users get TCGplayer movers (`HISTORY_SOURCES`) and the `total_usd` series. The Cardmarket and TCGplayer APIs were checked 2026-12-07: Cardmarket accepts no new API applications, and both prices already arrive via Scryfall.
- `getPrice(sfCard, foil, { price_source })` → numeric value
- `formatPrice(value, priceSourceId)` → `"€1.23"` or `"$1.23"`
- `getPriceWithMeta(sfCard, foil, opts)` → `{ value, symbol, isFallback, pct }`
- Manual overrides stored in `localStorage` as `arcanevault_manual_prices`
- Price source from `useSettings().price_source` — always pass it down; never hardcode.

#### Cost basis: `cards.purchase_price` is filled by the database, not the client

`purchase_price` is what every P&L surface subtracts from the current market price
(`Stats.jsx`, `filterCore.js`), so a row left at 0 is not "free" — it is *invisible* to
profit/loss entirely. Three insert paths used to leave it there: the scanner never sent the
column, plain decklist imports have no price to send, and `commit_trade` falls back to 0 for
an unpriced want. A 400-card scanned binder was therefore untrackable.

The `cards_default_purchase_price` **BEFORE INSERT trigger** on `cards` now fills it from the
latest `card_prices` EUR snapshot (today's, else yesterday's) whenever the caller supplied
none. **Do not re-add per-call-site price plumbing** — the trigger already covers the scanner,
AddCardModal, ImportModal, `commit_trade`, `deckBuilderWrites` and anything added later, with
no extra round trip. A price the user typed always wins: the trigger's `WHEN` clause only fires
on 0/null. AddCardModal separately pre-fills its visible field via `getMarketPrice` on every
printing/foil change, so what it stores is what the user saw.

Always EUR (`price_regular_eur` / `price_foil_eur`, i.e. `cardmarket_trend`), matching every
pre-existing row and filterCore's hardcoded P&L source. `cards.currency` exists but nothing
reads it. **No foil → non-foil fallback**, matching `getPriceWithMeta`: a foil with no foil
price has no market price anywhere in the app, and inventing one makes its P&L wrong rather
than absent. ~99 rows stay at 0 for this reason.

> **A merge must never send `purchase_price: 0` for a card the user already owns.** A PostgREST
> upsert fires the BEFORE INSERT trigger *before* the conflict resolves, so `excluded.purchase_price`
> holds the trigger's market price — a payload carrying 0 replaces the stored cost basis with
> *today's price*, not with 0. `resolvePurchasePrice(incoming, existing)` in `deckBuilderWrites.js`
> is the single rule (supplied wins → else stored → else 0) and is used by
> `buildOwnedCardUpsertRows`, `saveOwnedCardsAdditive` and ImportModal's `additiveUpsertInBatches`.
> The scanner is safe a different way: `aggregateOwnedRows` omits the column entirely, so it never
> lands in the `DO UPDATE SET` list.

### Icons

All SVG icons live in **`src/icons/index.jsx`** — this is the single source of truth for iconography.

- 66 icons, all `viewBox="0 0 16 16"` (except `SettingsIcon` which uses `0 0 24 24` to match its detailed gear path), `currentColor`, props: `size` (default 16), `color`, `className`. See [DESIGN.md](DESIGN.md) §9 for the icon rules.
- **`SettingsIcon`** uses the same detailed Material-style gear as the CardScanner menu button. Do not replace it with a simpler cog.
- `src/components/Icons.jsx` is a compatibility shim — it re-exports folder-type icons from `src/icons`. Import new icons directly from `../icons` (or `../../icons` from scanner/).
- When adding new icons, add them to `src/icons/index.jsx` following the existing pattern. Never use `⚙`, `☰`, `✕`, `⊞`, `≡`, `⊟` Unicode characters as icon substitutes — use the SVG components instead.

Categories: Navigation · Actions · Folder types · View modes · Status · Game · UI chrome.

### Settings

`useSettings()` returns all user preferences plus `save(patch)`, `syncNow()`, sync status, and the last sync error. Settings write to `localStorage` immediately and debounce a Supabase upsert (800 ms).

Important settings: `theme`, `oled_mode`, `higher_contrast`, `reduce_motion`, `font_size`, `font_weight`, `card_name_size`, `price_source`, `grid_density`, `show_price`, `default_grouping`, `nickname`, `anonymize_email`, `keep_screen_awake`, `show_sync_errors`, `premium`, `profile_config`, `new_decks_public`.

**`new_decks_public`** (Settings → Deck Builder → *Make New Decks Public*, off by default, a
`user_settings` column since 2026-12-15) stamps `is_public: true` into every deck the user
creates **or copies** — Builder's New deck, duplicates, copying someone else's deck from
`/d/<id>`, and each "new deck" box in Decks / Collection / Import / Scanner. Wrap any new
`folders` insert of a deck in `withNewDeckVisibility(row, new_decks_public)`
(`src/lib/newDeckVisibility.js`); it ignores binders, wishlists and group containers. It never
touches existing decks. The **second half of a linked pair** (Make collection deck, Edit in
Builder) takes its partner's visibility via `pairedDeckVisibility()` instead: the community
browser hides a linked collection deck, so a private builder half would make a public deck
vanish. Because a public deck can now exist before it has a card, `get_community_decks`
skips decks whose `deck_card_count` is 0.

The Scryfall metadata cache TTL is **not** a user setting — it's the static `SCRYFALL_CACHE_TTL_MS` (24 h) exported from `src/lib/scryfall.js`. The old `cache_ttl_h` setting and its `user_settings` column were removed 2026-07-17.

Always read these values from `useSettings()` instead of hardcoding defaults.

#### Premium Themes

`PREMIUM_THEMES = new Set(['obsidian', 'crimson_court', 'verdant_realm'])` — these themes require `settings.premium === true`. The `premium` flag is set server-side only (Stripe webhook → edge function → `user_settings`). **Never** allow client code to set `premium: true` directly; `SettingsContext` strips it from any local write. On successful Stripe checkout, the URL will contain `?premium_checkout=success` — `SettingsContext` detects this, polls for the server flag, and applies the theme.

`DEFAULT_BENTO_CONFIG` is exported from `SettingsContext` and used by `Profile.jsx` for the bento-grid block order.

### Filtering & Sorting

Heavy filtering runs in a **Web Worker** (`src/lib/filterWorker.js`). The worker receives `{ id, cards, sfMap, search, sort, filters, priceSource, cardFolderMap }` and posts back sorted results. `matchNumeric(valStr, op, minStr, maxStr)` handles `= | < | <= | > | >= | between | in`.

The worker and the non-worker path (`applyFilterSort` in `CardComponents.jsx`) both call `src/lib/filterCore.js`, so filter logic lives in one place.

`EMPTY_FILTERS` is exported from `CardComponents.jsx` — always spread it as defaults.

### Card search syntax (Scryfall-style)

Every card search box understands Scryfall syntax (`t:goblin c:r mv<=2`, `-`, `or`, parentheses, `!"exact"`), with a **?** button (`components/SearchSyntaxHelp.jsx`) that opens a reference whose examples fill the box when tapped. Plain names behave exactly as before. `hasSearchSyntax()` (`src/lib/searchSyntax.js`) decides which path a query takes, and it only fires on a **known** keyword followed by an operator, so names with colons ("Circle of Protection: Red") stay name searches.

There are two engines, on purpose:

- **Scryfall-backed** — Home Card Lookup (`buildLookupQuery` passes syntax verbatim instead of wrapping it in `name:"…"`) and the DeckBuilder *Add cards* panel (`searchCards` routes syntax to Scryfall and keeps plain names on the `search_deck_builder_cards` RPC). Scryfall's own parser is the authority, so every keyword works with no DB cost. A 400's `details` text is shown under the box, as are `warnings` for ignored terms (`fetchLookupPage` in `cardLookup.js`; `sfGetOrStatus` now returns the error body). The deck builder dedupes by name and overlays `get_deck_builder_display_printings` so prices still come from `card_prices`. A local parser over `oracle_cards` was rejected: fewer keywords, and that table's search has already hit statement timeouts.
- **Local** — Collection, binders, decks, wishlists and shared folders. `filterCore` sends syntax to `parseSearchQueryCached` + `matchesSearch`, which evaluate it over the owned rows and their `sfMap` entries in the filter worker. It answers only what that cached metadata holds (name, oracle, type, colors, identity, mana, mv, pow/tou, rarity, set, cn, artist, format/banned/restricted, keyword, produces, prices, lang, a set of `is:` values) plus collection-only `qty:`, `cond:`, `is:altered`, `is:misprint`. Anything else (watermark, frame, year, tagger tags…) drops out of the query, as Scryfall treats an unknown term, and FilterBar names the dropped terms under the box. Known limits: oracle text is the front face, truncated at 600 chars; `c:` falls back to the mana cost when an entry has no `colors`.

`src/lib/searchSyntaxGuide.js` is the help content and marks each keyword `local`. Its test parses every local example and fails if any term would be ignored, so the help can't advertise a keyword the collection filter can't answer. Add the evaluator first, then flip the flag.

Card Lookup results open in the shared read-only `CardDetail` modal, with its previous/next steppers fed by `useCardDetailNav` over the loaded results. A side-by-side detail pane shipped first and was dropped the same day: it duplicated the modal the rest of the app already uses. The results grid has an S/M/L card-size toggle (`av_lookup_grid_size` in localStorage) and infinite scroll through an IntersectionObserver sentinel, with Load more kept as the fallback. The modal pre-loads the next page when it gets within 3 cards of the end.

### Collection Folder Membership Sync

`src/pages/Collection.jsx` loads binder/deck membership in two phases:

1. Read `folders` + `folder_cards` + `deck_allocations` from IDB first and build `cardFolderMap` immediately.
2. React Query (`placementsQuery` with `fetchFolderPlacements`) full-fetches `folder_cards` + `deck_allocations` from Supabase on load and writes through to IDB. `staleTime` is 10 min; mutations call `queryClient.invalidateQueries(['folderPlacements', user.id])` to force a refetch.

Deletes are hard `.delete()` calls — full fetches see absent rows naturally, so soft-delete didn't buy us anything and just leaked dead tuples. If you change placement writes, preserve `updated_at` behavior on `folder_cards` and keep `deck_allocations` sync logic aligned or collection/deck badges will drift.

### Collection Ownership Rules

Owned collection cards cannot exist without at least one binder or collection-deck placement.

- `src/lib/collectionOwnership.js` holds the cleanup helpers.
- When removing cards from binders or collection decks, only delete the underlying `cards` row if no `folder_cards` or `deck_allocations` placement remains anywhere else.
- Deleting a non-empty binder or deck must offer transfer options so cards can be moved instead of being implicitly deleted.

**One `cards` row can be placed in several folders**, and Collection renders one tile per placement (`_displayKey`/`_displayFolder`), so the tiles look like independent cards. But the row's *identity* — `card_print_id`, `foil`, `language`, `condition`, i.e. exactly the columns in the `cards_unique_owned_print_idx` unique index — is shared by every copy on that row. Editing any of them from a tile must be scoped to that placement, never written straight to the row (doing so restamps every copy of the card in every location).

All four go through the **`change_owned_card_identity(p_card_id, p_new_print_id, p_foil, p_language, p_condition, p_folder_id, p_qty)`** RPC (null = keep that column). It splits the row — moving only that folder's copies onto a new or existing row and re-pointing the placement — inside one transaction, because `cards.qty` must always equal the sum of its placements and separate client writes could break that mid-way. It merges into an already-owned identity only when that row is in the *same* folder, and otherwise refuses with errcode 23505 (`src/lib/changePrinting.js` maps the message). Quantity edits are not part of it: `CardDetail.handleSave` applies the qty change first, then calls the RPC, so each step is self-consistent on its own. A zero-quantity placement violates `deck_allocations_qty_check` — delete an emptied slot, never decrement it to 0.

### Deck Model

- `deck_cards` is the source of truth for intended deck contents in Builder.
- `deck_allocations` is the source of truth for owned cards assigned into collection decks.
- `folder_cards` is for binder/list placement and should not be used as deck-content truth.
- Collection deck sync and "Make Collection Deck" must operate on exact owned `cards.id` rows, not just card names.
- Foil and non-foil must be treated as different exact matches in allocation logic.

#### Linked Deck Pairs

A builder deck (`builder_deck`) and a collection deck (`deck`) can be linked as a pair. Linking is stored in each folder's description meta blob (managed by `parseDeckMeta` / `serializeDeckMeta` in `deckBuilderApi.js`):

- `linked_deck_id` — stored on the builder deck, points to the paired collection deck `folder.id`
- `linked_builder_id` — stored on the collection deck, points to the paired builder deck `folder.id`
- `sync_state` — `{ version, last_sync_at, last_sync_snapshot, unsynced_builder, unsynced_collection }` — tracks per-pair drift

Key helpers in `src/lib/deckSync.js`:
- `getLinkedDeckIds(folderOrMeta)` — extracts both IDs from either a folder row or a parsed meta object
- `getSyncState(folderOrMeta)` — returns current sync state with safe defaults
- `withLinkedPair(meta, { linkedDeckId, linkedBuilderId })` / `clearLinkedPair(meta, side)` — immutably update link fields
- `writeSyncState(meta, syncState)` — immutably update sync_state
- `normalizeBuilderCards(rows)` / `normalizeCollectionCards(rows)` — canonicalize cards for diff comparison

In `Builder.jsx`, clicking a collection deck that has `linked_builder_id` navigates to the builder version at `/builder/<linked_builder_id>` instead of the collection deck view.

**A pair is two `folders` rows, so anything shown for "the deck" must be written to both.** Never `sb.from('folders').update({ name })` a deck directly — use `renameFolder(folderId, name)` from `deckSync.js` (the `rename_folder` RPC), which resolves the counterpart and renames both rows. It accepts any folder type, so binders and wishlists can use it too; propagation only applies to deck pairs. This bites asymmetrically and looks like "rename works one way": the /builder index renders the *collection* side of a linked pair, so renaming from the collection side appeared to propagate while renaming from DeckBuilder appeared to do nothing. The same rule already applies to visibility (`set_linked_deck_visibility`) and bracket (`set_deck_bracket_state`, which replaced `set_linked_deck_bracket` on 2026-12-14; the old RPC stays only for tabs still running an older bundle).

Format legality and commander color identity checks are in `src/lib/deckLegality.js` via `getCardLegalityWarnings({ card, formatId, formatLabel, isEDH, commanderColorIdentity, rulebreakers })`.

#### Commander text that changes deckbuilding

`src/lib/deckCommanderRules.js` owns two unrelated families that answer the same question. **Never re-derive an off-color check by hand** — `offColorIdentity(card, allowedColors, ctx)` is the single place that decides, and it collapses to the plain Commander rule when `ctx` is null.

**1. Rulebreaker** (`mbc`, 2026-11) — an ability word on eight legendary cards that **exempts a subset** of cards from color identity: off-color Angels (Seluma), any lands (Grizzlegom), artifact creatures + Equipment (The Everforger), Auras (The Unluckiest Planeswalker), Phyrexians (Valko Indorian), creatures at MV 7+ (Maular), one chosen extra color for instants/sorceries only (Tolabow), and no maximum deck size (Whtz).

**2. Chosen-color commanders** — The Prismatic Piper, Faceless One, Clara Oswald: *"If <name> is your commander, choose a color before the game begins. <name> is the chosen color."* This **widens the whole deck's identity**, not a subset.

> **Scryfall reports all three chosen-color commanders as `color_identity: []`, and that is a data-model limit, not a rules statement.** It cannot encode "whatever the player picks". The ability is a characteristic-defining ability; CR 903.4 folds CDA-defined colors into color identity and CR 604.3 makes CDAs function *outside the game*, i.e. during deckbuilding — the same mechanism that gives Transguild Courier a WUBRG identity off a `{4}` mana cost. Reading the `[]` as "colorless" silently forbids the deck's own chosen color. This was gotten wrong once.

- `getCommanderRuleContext({ commanders, chosenColors })` → `{ active, rules, noMaxDeckSize, identityColors, colorChoices }`, or an inactive context. DeckBuilder memoizes it as `rulebreakers` and passes `null` when no rule is in force; **BuildAssistant keys a data reload off its identity**, so keep it memoized.
- **`identityColors` is unioned into DeckBuilder's `colorIdentity` memo**, so every downstream consumer (warnings, combo filter, manabase/Karsten, build plan, identity pips) gets it with no plumbing of its own. That memo therefore depends on the context — keep the context declared first.
- Both families are **parsed from oracle text**, so future printings need no code change. `COMMANDER_RULE_OVERRIDES` is the escape hatch for wording the parser can't safely read — currently only Tolabow.
- The chosen-color parser requires *"is your commander"* **and** *"before the game begins"* **and** *"is the chosen color"* together. That conjunction is what keeps in-game effects out: Alloy Golem and Shimmerwilds Growth say "is the chosen color" about a battlefield permanent, and Iona/Painter's Servant choose a color on ETB. Tests pin both directions.
- Matching uses the **front face only** (CR 712.4a: a DFC has only its front face's characteristics outside the game). Callers must therefore supply `type_line` and `cmc`, not just `color_identity` — a probe missing them silently matches nothing.
- A **colorless** commander with a Rulebreaker still restricts the deck, so the identity check must run even when `commanderColorIdentity` is empty. Guard on `identity.length > 0 || rulebreakers?.active`, never on identity alone.
- Color choices are **persisted, not inferred**, in `deckMeta.rulebreaker_colors` keyed by lowercased commander name. Any future choice-granting card gets the picker for free by declaring `chooseColors`; `label` on the choice tells the UI whether the pick joins the deck identity or only widens a Rulebreaker's named subset.

Consumers: `useDeckWarnings.js`, DeckBuilder's `deckWarnings` + `colorIdentity` + search results + deck-size badge, `analyzeBuildPlan()`, and `SpecificCardSearch`.

### Trade Post

A per-user public trade listing at `/trade/:username` (`src/pages/Trade.jsx`, a **public** route — `get_trade_post` is granted to `anon`). Haves = every card the owner **marked for trade**; wants = the wishlists selected into `user_settings.trade_wants`. Opt-in via `user_settings.trade_open`. Owner surfaces are the **Trade Post** and **Proposals** tabs of `/trading`.

**Marking a card for trade never moves it** (since 2027-01-02, `20270102120000_trade_marks.sql`; before that, haves were a protected "For Trade" binder, so offering a card meant moving it out of where it physically lives). Two scopes and one override, all read by `private.trade_have_rows(uid)`, the single rule behind both `get_trade_post` and the owner's `get_my_trade_haves()`:

- **A binder or collection deck**: `folders.for_trade` — everything in it, cards added later included (folder menu *Mark all for trade*, also the tile cog menu).
- **Everything**: `user_settings.trade_all` (*Offer my whole collection* in the Trade Post setup), decks included.
- **A copy**: `folder_cards.trade_qty` / `deck_allocations.trade_qty` on the placement, set from a selection with *Trade…* in the bulk bar (Collection, binders, collection decks). **`null` follows the scopes; a number overrides them** — `2` offers two copies of an unmarked binder, `0` excludes a card from a marked binder/deck/collection (Jan chose live marks *with exclusions*). `tradeOverrideFor()` (`src/lib/tradeMarks.js`) picks the value: inside an active scope, offering every copy stores `null` and unmarking stores `0`; outside one, a mark is a count and unmarking clears it. Note that `least()`/`greatest()` skip nulls in SQL, which is why `set_trade_marks` writes a null override explicitly.
- Turning a scope on goes through **`set_trade_scope(folder_id | null, on)`**, which also drops the positive copy counts inside it (the scope covers them) and keeps exclusions. For a binder or deck the client then clears those exclusions too (`setFolderForTrade` → `clearFolderExclusions`; Jan, 2027-01-02: a fresh tick offers everything, after a re-ticked binder whose cards had all been stopped offered nothing), so *Mark all* really offers all. *Offer my whole collection* keeps exclusions.

A card row offers the sum over its placements, capped at `cards.qty`; notes (`trade_note`, on both placement tables, ≤ 500 chars) are joined per card row, and the wizard writes one note to every placement of a card (`setTradeNote`). Tiles badge their own offered copies (`_trade_qty`, `placementTradeQty()`), mirrored client-side from the same rule — change both together. `deck_allocations_view` carries `trade_qty` (appended last). **The public post is capped**: `get_trade_post(username, query)` returns the first 1000 haves by name with `haves_total`, and a name search reaches the rest — an uncapped whole-collection post for the largest account (12.5k card rows) took 3.5–9 s and 3.5 MB. The migration turned all 11 For Trade binders into ordinary binders, deleting none: the 2 holding cards stay marked for trade, the 9 empty ones (created automatically on a first visit to Trading) are unmarked; `isTradeBinder` is no longer read anywhere except backup restore, which maps a pre-2027 file's For Trade binder to a marked binder.

- **Finding and unmarking.** *For trade* is a Special filter chip (`specials: 'for_trade'`). Binder and deck browsers stamp `_trade_qty` before the filter worker, so `filterCore` applies it; Collection resolves `_trade_qty` per placement tile *after* the worker, so it strips the chip from the worker's filters and drops tiles in `displayCards` (the header counts `shownUniqueCount`). The wizard's *Trading away* step has three views: *On offer*, *Binders & decks* (searchable, a tick per folder through `set_trade_scope`) and *All cards* (every binder and deck placement, searchable, an Offer toggle or a copy stepper per placement through `set_trade_marks`; rows from `buildTradePlacementRows`, values from `tradeQtyForCount`), so nothing needs leaving Trading. Its card list shares Collection's `['cards']` and `['folderPlacements']` queries and keeps this session's writes as local overrides, refetching placements once on close. Its *Stop* on a card calls `stopOfferingCards()`, which stores 0 only where a scope would still offer the copy (`stopOfferingRows`) and clears the mark elsewhere, so a later *Mark all* isn't blocked by a stray exclusion. Compare lists trade-marked copies first, with their count.
- **Each card is priced in its owner's source** (Jan, 2027-01-02). `get_trade_post` returns the post owner's `price_source` (`20270102140000_trade_post_price_source.sql`); `/trade/:username` reprices the post's haves and wants from `card_prices` (`getTradePostPrices`) in that source, falling back to the RPC's built-in Cardmarket EUR `price` only for Cardmarket. A copy the visitor offers is priced in the visitor's own source, which is why the route is wrapped in `SignedInSettings`. The owner viewing their own post (nickname match) sees an edit link instead of *Propose a trade*, which `propose_trade` refuses anyway.
- **Proposals carry copy counts and printings.** The visitor sets how many copies of each requested card (up to what the post offers) and can offer, with a tap on a *Looking for* tile, cards they own from the owner's wants (`getMyCardsByNames` over their own `owned_cards_view`, any printing; `pickOfferRow` picks exact print+finish, else print, else the biggest pile). Such an offer entry carries `set_code`/`collector_number`/`scryfall_id`/`foil`/`qty`, so settling (`matchGiveToOwnedRows`, `pickPrintingForReceive`) can find it; a typed name stays a bare `{ name, qty }`. `propose_trade` stores the jsonb as sent, so none of this needed a schema change.

**Agreeing to a trade and the trade having happened are two different events, and nothing settles on the first one.** This mirrors how Lootstack/Cardsphere/Deckbox work and is the whole point of the status model — do not collapse it:

```
pending → accepted        "yes, let's meet up"   — moves NO cards
        → completed       "we actually traded"   — moves NO cards
        → per-user settle  user reviews in Compare, presses Complete Trade
```

- `respond_to_trade_proposal` (owner only) and `complete_trade_proposal` (either party) only change `status` and notify the counterpart via a `trade_response` notification.
- **Settlement is per-user**, tracked by `owner_settled` / `proposer_settled`. Each side applies the trade to *their own* collection through the existing `commit_trade` flow; `mark_trade_settled` then stops a double-commit. It is deliberately **not** two-sided-atomic: the proposer's `offered` entries are free-text names that can't be resolved to their inventory, and `cards` is RLS owner-only — one user's action must never write another user's rows.
- `get_trade_proposals()` returns `{ incoming, outgoing }`; `requested`/`offered` stay proposer-relative, so **always** derive give/receive via `deriveProposalSides()` in `src/lib/tradeProposals.js` rather than re-deriving per call site.
- Settling deep-links to `/trading?tab=compare&settle=<id>`, which *stages* both sides (give resolved against owned placements, receive best-guessed to a printing) and warns about anything unresolved. `Complete Trade` remains the only thing that touches inventory.

**`/trading` has exactly two tabs — Trade Post · Compare — and no sub-navigation.** There are only two activities: your public listing and the proposals it produces (async, social), and working out what a trade is worth and committing it (a tool). They're one lifecycle, not separate destinations — a settled proposal hands off from `post` into `compare` via `?settle=<id>`. Legacy `?tab=proposals` / `?tab=log` links alias onto the two survivors (`TAB_ALIASES`).

Three rules that keep it flat, all of which were violated once and shouldn't be again:

- **Proposal direction is a row property, not a place.** Received and sent render as one list with a "From"/"To" marker; `sortProposals()` floats whatever is waiting on the viewer to the top. No Received/Sent switch.
- **Trade history is not a tab.** It's a collapsed *Past trades* section under the Compare tool that produces it, fetched on first expand.
- **Trade post settings are a wizard, not a page.** `components/trade/TradePostWizard.jsx` is a Build-Assistant-style modal (node stepper, one concern per step: availability → trading away → looking for → share) and deliberately shares that stepper's visual language. The tab itself shows only a compact status card (`TradePostManager`) plus the proposals list. The previous single-page form stacked all three concerns in one column, so picking which wishlists to feature meant scrolling past every card on offer.

The tab badge comes from `countActionable()`, which is why proposal state lives in `Trading.jsx` rather than inside `ProposalsInbox` — the count must exist before the tab is opened.

**There is no per-card "any version" flag.** `folder_cards.trade_any_version` was dropped 2026-08-02 (zero rows had ever set it): trade marks sit on *specific owned rows* — an exact print, finish, language and condition — so "I'd trade any printing of this" was a statement about a card the user may not own, wrongly hung off a concrete placement. `trade_note` stays; condition/language remarks are genuinely per-copy. `buildFolderCardInsertRows` in `src/lib/backup.js` ignores the field so pre-drop backup files still restore.

### Phone notifications (Android)

Three paths:

- **Push (social, instant):** a `notifications` INSERT of type like/comment/follow/trade_* fires
  `private.push_on_notification()`, which queues a `pg_net` POST of the row id to the
  **`send-push` Edge Function** (`verify_jwt = false`, authenticated by `x-push-secret`). It
  looks the row up with service_role and sends FCM HTTP v1 to every `push_tokens` row of the
  recipient, deleting tokens FCM reports `UNREGISTERED`. Phones register through
  `src/lib/pushNotifications.js` (`PushRegistrar` in `App.jsx`), via the `register_push_token` /
  `unregister_push_token` RPCs — clients have no direct table access, and an account holds at most
  5 tokens. The function URL and secret live in **Vault** (`push_function_url`,
  `push_webhook_secret`); without them the trigger does nothing. The secret exists only there:
  send-push checks a caller's header with the service_role-only `verify_push_secret()` RPC.
  Function secret: `FCM_SERVICE_ACCOUNT` (whole JSON). POST `{"check": true}` (with the header)
  tests Google sign-in and FCM without sending anything; a healthy answer is `google_token: ok`,
  `fcm_status: 400 INVALID_ARGUMENT` (the dummy token). A 401 with the right secret means
  PostgREST hasn't seen `verify_push_secret` yet — `notify pgrst, 'reload schema'` (hit on
  rollout, 2026-12-06, after DDL from the SQL Editor). Likes/follows from the same actor on
  the same deck push at most once an hour, so unlike/like can't spam a phone.
  **`android/app/google-services.json` must ship with the push plugin** — `register()` crashes
  the app on a build without Firebase, so `build-android.yml` refuses to build without the file.
- **Push (price alerts, daily):** pg_cron `daily-price-alert-pushes` (08:00 UTC) runs
  `private.queue_price_alert_pushes()`: for every account with a push token, alerts on and phone
  notifications on, it intersects the last two days of `card_price_moves` with the owned cards at the
  person's own thresholds and currency (mirroring `alertsFor()`), inserts up to 10 `price_alert`
  rows with the app's `price:<id>:<date>:<finish>` keys (`ON CONFLICT DO NOTHING`, so a move the app
  already raised is skipped), and POSTs the new row ids per person to send-push, which sends **one**
  summary push on the `price_alerts` channel. A fixed morning time on purpose: the movers workflow is
  scheduled 15:30 UTC but GitHub has started it as late as 22:41, past midnight in Sofia. With push
  registered the app **switches the background runner off** (`PriceAlertWatcher`), since it would
  only repeat the morning push hours later. High-priority FCM gets through Doze with no battery
  exemption; asking for `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` was considered and rejected
  (2026-12-07) because Google Play only allows it for alarm/messaging-type apps.
- **App open:** `PriceAlertWatcher` checks `card_price_moves` ~6 s after launch and raises any
  move it has not raised before (`src/lib/nativeNotifications.js`).
- **App closed, no push (fallback):** `@capacitor/background-runner` runs `public/runners/notifications.js`
  every 6 h (`capacitor.config.json`), Android permitting. It reads price moves with the anon key,
  and social activity via `get_notification_digest(notification_key)`. It is configured **only on a
  phone without a push token**; a phone with one gets its config cleared, or the runner would
  re-announce hours later what push already delivered.

**Settings shows what actually happened on the phone**, under *Show on Phone*: *Instant
Notifications* (`getPushStatus()` — old APK without the plugin, no permission, Firebase
registration error with its message, server refused the token, or connected) and *Background Price
Check* (`getRunnerStatus()` — a pre-fix runner answers the config event with nothing, the fixed one
with `{ seen }`). Every one of those failures used to be silent; start any "no notifications"
report by asking for those two lines. Server side: `push_tokens` empty means the phone never
registered, and the runner leaves no request in the API logs at all if it never ran.

The runner has its own JS context and key-value store, and **the only way the app can write that
store is `BackgroundRunner.dispatchEvent`** — the plugin has no `putKV`. Until 2026-12 the app
called one, every call failed silently, and the runner never once had a config: no notification was
ever raised with the app closed. Config travels as `details.config` on the runner's **own scheduled
event** (`checkNotifications`), never a new event name: the runner ships inside the APK while app
code ships with the web deploy, and on Android a dispatch to an event the runner doesn't listen for
never resolves and blocks the thread every plugin call shares. Runner changes therefore need a new
APK to reach a phone.

### Official account and Commander precons

`public.official_accounts` lists accounts run by Deckloom itself; each gets the **Deckloom badge**
(`components/OfficialBadge.jsx`, fed by `useOfficialAccounts()` in `src/lib/officialAccounts.js`) on
community deck tiles, `/d/<id>` and its profile. Rows are added only from the SQL Editor or
service_role — clients can read the list (signed out too) and nothing else, the same trust model as
`premium`. Never derive "official" from a nickname: anyone can pick one.

The first official account publishes **every released Commander precon** from MTGJSON
(`scripts/sync-precons.mjs`, pure helpers in `scripts/lib/precon-core.mjs`, run by the
*Sync Commander Precons* workflow — **daily at 05:50 UTC**, after the price sync has inserted new
prints, so a new set's precons appear on release day; a manual run is a dry run by default). A
skipped precon turns the run red, and the Health Check warns after 40 h without a success. Rules it keeps:

- **Exact printing and finish.** Each card is the precon's own `scryfallId` → `card_prints` row,
  foil as sold (etched is stored as foil: `deck_cards` has one finish flag). A missing print is
  fetched from Scryfall through `shouldInsertPrint`/`buildPrintRow`; a deck that still has an
  unresolved printing is **skipped whole**, never loaded with a substitute.
- **Release date, not load date.** `created_at` and `deck_modified_at` are the release date (the
  `deck_cards` insert trigger stamps now(), so the loader writes it back afterwards). Precons whose
  release date is still ahead wait for a later run.
- **Idempotent.** A loaded deck's meta carries `precon.file`; a re-run only adds new files and never
  edits or deletes. Reissues with the same name (Commander Anthology) get the set name as a suffix.
- Planechase planes / Archenemy schemes and tokens are not stored (not deck cards, and
  `card_prints` excludes those layouts). Every precon is tagged `Precon`, so the community tag
  filter can find them.
- Measured 2026-12-15: 206 Commander precons (2011-06 → 2026-11), all 100 cards, ~18k card lines.



`MINIMUM_AGE = 16` (`src/lib/ageGate.js`). **GDPR Art 8 sets 16 as the consent age unless the
user's own member state lowered it** — the range in force is 13-16 across the EU (Bulgaria 14,
Czechia 15, Germany/Netherlands/Ireland 16). The applicable age is the *user's* country, not the
operator's, so 16 is the only value correct everywhere; the operator being established in Bulgaria
does **not** make 14 the right number. Changing it is a legal decision, and a test pins it.

**The declaration is a property of the account, checked after authentication — not a form field.**
The signup checkbox in `Auth.jsx` only covers the email path: the Google and Discord buttons sit
above the Sign in / Create account tabs and serve both, so a click carries no signal about whether
an account is being created and the form may never render at all. `AgeConfirmationGate` therefore
runs inside `PrivateApp` for any account whose `user_metadata.age_confirmed_at` is missing or
unparseable, which covers social signups and deep links. Form signups write the field at `signUp()`
so they are never asked twice.

**Accounts created before `GATE_ACTIVE_FROM` are grandfathered, not asked.** Interrupting an
existing user mid-session to ask about an account they have had for months was judged worse than the
gap it leaves — those accounts are treated as declared without ever having declared. A missing or
unreadable `created_at` is grandfathered too: that is a data anomaly, and locking someone out of
their own account over it is a worse failure than not asking.

It renders **instead of** the app, not over it — an overlay leaves the app mounted and reachable by
keyboard, back button or deep link, which makes the gate decorative. After a successful write it
calls `refreshSession()`, because the local session carries stale metadata and the gate would
otherwise re-render immediately. A failed write keeps the user on the gate rather than letting them
through, so a declaration is never silently lost.

Art 8(2) asks for verification effort proportionate to available technology; for a tracker with no
ads, profiling or payments, a self-declaration is that. It stops being a defence once there is
*actual knowledge* a user is under age (a bio, a parent's email) — at which point the account has to
be acted on regardless of what was ticked.

### Compliance documents

`docs/records-of-processing.md` (GDPR Art 30 register) and `docs/breach-response-plan.md`
(Art 33/34 runbook, including the breach register itself) are internal documents, not site pages.
They restate what the public legal pages already say, so a **public** repo is fine — but the Art 30
security section must stay a *general* description, which is all Art 30(1)(g) asks for. Do not
enumerate exploitable specifics there.

Update the Art 30 record when a processor is added, a new category of data is processed, or
payments are enabled.

### Database backups

The free plan has none, so `.github/workflows/db-backup.yml` runs `supabase db dump` nightly
(02:40 UTC) and stores the roles/schema/data files as a **GPG-encrypted** artifact for 90 days.
The repo is public and so are its artifacts, so they are only safe while encrypted with
`BACKUP_PASSPHRASE`. Never upload a dump unencrypted. The data dump leaves out tables the sync
workflows rebuild from Scryfall. A new table goes in the backup automatically; only add it to the
`-x` list if a workflow can rebuild it. Restore steps are in `docs/database-backup.md`.

### Monitoring and alerts

A failed **Health Check** run (`.github/workflows/health-check.yml`, hourly) is the alert:
GitHub emails the owner. `scripts/lib/health-core.mjs` holds the rules (tested in
`src/lib/healthCheck.test.js`); `scripts/health-check.mjs` probes the site and entry bundle,
`/sw.js` cache status, the edge cert and the origin TLS handshake, the og Worker (`/api/decklist/<zero uuid>` must
answer the Worker's own 404), Supabase Auth health and providers, and the service_role-only
`monitoring_status()` RPC (DB size, pg_cron failures/overdue jobs, price freshness, write
quotas, signups, send-push errors). **Critical** findings fail every hourly run; slow-burning
**warnings** fail only the `47 7 * * *` run, so they cost one email a day. Probes retry once
before failing. **Info** findings never fail: Cloudflare challenges GitHub's runners on HTML
(`cf-mitigated: challenge`), so a challenged homepage is read from the origin instead, and the
origin's `*.github.io` cert is noted rather than graded. Logs are public — print aggregates
only, never user ids.

GitHub runs schedules hours late and sometimes skips them, so an external UptimeRobot check
on the site plus Cloudflare's free DDoS and Universal SSL alerts sit alongside it. Setup
steps and the full check list: `docs/monitoring.md`. When adding a scheduled workflow or a
pg_cron job, add it to `SCHEDULED_WORKFLOWS` (workflows; pg_cron is picked up automatically,
daily vs weekly from the weekday field).

### Traffic Analytics

Three independent sources feed the **Traffic** tab in `/admin`. They measure different
things and must never be added together or plotted on shared axes — edge requests
include bots and assets, beacon page views are humans, deck views are one specific action.

| Source | What it measures | Where it comes from |
|---|---|---|
| Zone analytics | Every edge request, bots and assets included | `httpRequests1dGroups`, collecting since the domain was proxied |
| Web Analytics beacon | Human page views, referrers, countries, SPA route changes | `rumPageloadEventsAdaptiveGroups`, auto-injected at the edge |
| Deck views | Opens of a public `/d/<id>` shortlink | `deck_view_stats` / `deck_view_daily`, written by the og-worker |
| People | Activation and retention — who started, who came back | `admin_user_activity_summary()` over owned-data writes |

**The beacon is cookieless and therefore deliberately NOT gated on `src/lib/consent.js`.**
That module's `analytics` flag defaults to false and no UI exists to grant it, so gating
on it would silently disable the beacon forever. Cloudflare Web Analytics writes nothing
to the device, which is why `/storage` can still say DeckLoom sets no tracking cookies and
why there is no consent banner. **If a tracker that does store on the device is ever added,
it must be gated there** — and both `/storage` and `/privacy` must be updated with it.

**The beacon is injected by Cloudflare at the edge, not by us.** Web Analytics -> Manage site
is set to *Enable* (automatic injection), so `VITE_CF_BEACON_TOKEN` is deliberately left unset
and `src/lib/analytics.js` never fires — **setting it would double-count every page view**.
The module stays as the escape hatch for switching to *Enable with JS Snippet installation*.
That setting was originally *"Enable, excluding visitor data in the EU"*, which silently dropped
most of the real audience; if beacon numbers ever look implausibly low again, check it first.

`src/lib/analytics.js` injects the beacon only on `deckloom.app`, and never under Capacitor.
**The native check must stay a runtime `Capacitor.isNativePlatform()` call** — `capacitor.config.json`
sets `server.url` to `https://deckloom.app`, so the native WebView loads the *deployed web bundle*,
where `import.meta.env.VITE_CAPACITOR` is false and the hostname is the production host. A
build-time flag check would never fire and every native session would be counted as web traffic.

**The Cloudflare API token must never reach the browser** — it reads the whole account.
That is the entire reason `supabase/functions/admin-traffic-summary/` exists: it is an
admin-gated proxy following the same `admin_users` guard as the other `admin-*` functions.
Secrets: `CF_API_TOKEN` (Account Analytics:Read + Zone Analytics:Read only), `CF_ACCOUNT_ID`,
`CF_ZONE_ID`. **`CF_RUM_SITE_TAG` is optional and normally unset** — no filter means the
account's RUM data, which is right while there is one Web Analytics site.

> **The site tag cannot be discovered from the API, and an auto-discovery attempt was built and
> removed.** `/accounts/<id>/rum/site_info/list` returns **403 for any scoped API token**: the
> account permission list contains `Account Analytics` and *no* Web Analytics entry, so nothing
> grants that endpoint — only the Global API Key reaches it, which is not a credential to hand
> an edge function. Do not re-add the lookup. If a second site ever exists, read the tag from
> the Web Analytics dashboard URL and pin it. Note Cloudflare keeps **two** ids per site:
> `site_token` goes in the JS snippet, `site_tag` is what GraphQL filters on — passing the
> token returns an empty result set rather than an error.

RUM filters are inlined into the query string rather than passed as GraphQL variables, because a
variable requires naming its input-object type exactly and a wrong name fails the entire query.

**All three daily series are zero-filled across the requested range** (`dateSeries.ts`) before they
reach the client. No source returns a row for a day with no activity, and the charts use a
*categorical* x-axis — so an unfilled gap is not drawn as a gap, the day is dropped and the
surviving points close ranks. Three scattered points across a month rendered as an evenly spaced
line that looked like a growth trend. Dates are handled as UTC `YYYY-MM-DD` strings; local-date
arithmetic repeats a day across a DST boundary.
Each source degrades independently, so a missing secret or a
renamed GraphQL dimension blanks one card instead of the whole tab; RUM breakdowns are issued
as separate requests for exactly that reason. Responses are cached 10 min in function module
scope because the Cloudflare analytics API is rate-limited.

**Activation and retention are computed from owned-data writes, and two obvious
signals are deliberately unused.** `auth.users.last_sign_in_at` only updates on an explicit
sign-in and Supabase sessions auto-refresh, so reading it as "last seen" reports almost every
active user as never having returned. `user_settings.updated_at` is written by backfills — the
2026-08-08 `assign_default_user_settings_on_signup` migration touched one row for each of 15 users
on a single day, which reads as 15 people active that day. "Active" therefore means a day on which
the user created or edited a card, folder, deck card or allocation. **Return rate is measured
against activated users, not all accounts**: someone who signed up and never opened anything has
not churned from the product, and folding them in conflates a marketing problem with a retention
one. Rates are null rather than 0 when the denominator is empty, so a fresh install does not read
as total failure. `admin_user_activity_summary()` aggregates in Postgres so the row scan never
crosses the wire. It is `revoke execute ... from public` **plus an explicit
`grant ... to service_role`** — revoking from PUBLIC is correct (revoking only from anon and
authenticated leaves a function world-callable) but it takes `service_role` with it, and that is
the role every `admin-*` edge function authenticates as. Omitting the grant fails at runtime with
"permission denied for function", not at deploy.

**Deck view counting stores no per-view rows.** `record_deck_view(uuid)` keeps a running total
plus one row per deck per day — a pageview log would be unbounded growth in a database already
dominated by the Scryfall catalogue, and it would turn an aggregate count into personal data.
The RPC is gated on the same `is_public` meta flag as `get_deck_og_meta`, so private decks never
accrue counts and probing random UUIDs reveals nothing.

> **`/d/` must stay in `navigateFallbackDenylist` (`vite.config.js`) or counting silently breaks.**
> `navigateFallback` is precache-first, not offline-only: with the service worker installed it
> answers every in-scope navigation from its own cache, so a `/d/<id>` open never leaves the
> browser, Cloudflare never sees the request, and the worker never runs. Until 2026-09-01 deck
> views were therefore recorded **only for people who had never visited DeckLoom before** — every
> returning visitor was invisible, which is why a real shared link opened by a real user produced
> no row while a `curl` did. The cost is that a shared deck no longer opens offline; its data
> needs the network anyway. A test pins the entry. The worker excludes crawlers (an unfurl
is not a reader) and dedupes per client for 6 h via the Cloudflare Cache API, and the write runs
in `ctx.waitUntil()` so it never touches response latency.

### Upcoming sets & spoilers

`/sets` (release calendar) and `/sets/:code` (per-set spoiler page) are **public** routes. Home's Upcoming Sets panel links into them rather than out to Scryfall.

- **Released sets use the same page.** `/sets?tab=released` lists every released paper set by year (`selectReleasedSets`: the calendar's types plus Duel Decks, From the Vault, Spellbook, Premium Deck, Planechase, Archenemy, Commander Collection and Un-sets; no tokens, promos, art series, boxed sets or digital sets, and nothing larger than the `MAX_SPOILER_PAGES` × 175 printings the page can load, which drops The List). It has a name/code search and a coarse type filter (`RELEASED_SET_FILTERS`). On a released set `/sets/:code` drops the spoiler wording, sorts by card number by default and hides the *Recently spoiled* sort. Reached from the tab, the Home panel's *Browse released sets* link, *View full set* in each Stats Set Completion panel, **Sets** in the app menu (desktop account menu beside Rulebook, phone menu just below Trading; `/sets` is outside `Layout`, so it carries its own Home link), and the **set name in `CardDetail`**, which links `/sets/<code>` for every card.
- **Window scroll is reset and remembered by hand** (`src/hooks/useWindowScrollMemory.js`). Pages outside `Layout` scroll the window, and `BrowserRouter` has no scroll restoration, so until 2027-01-01 a set page opened at the sets list's depth (with its top tiles still unloaded, since they are `loading="lazy"`). `useWindowScrollReset` (in `RouteHeadSync`) scrolls to the top on a path change that isn't Back/Forward; `useWindowScrollMemory(ready)` saves the position per history entry and restores it on Back once the page's list has rendered. The Released tab's search and type filter are URL params (`q`, `type`, replaced not pushed) so Back returns to the same filtered list.
- **A set name can lead to a set the Released tab leaves out** (tokens, promos, Secret Lair, The List): `/sets/:code` loads any set Scryfall lists, so those still open. A set bigger than `MAX_SET_PRINTINGS` (8 pages × 175) shows its first 1,400 printings with a note saying so (`isCardListCut`), and a code Scryfall doesn't list gets a plain "no set with that code" page, never a dead link.

- **Card tiles copy `VirtualCardGrid`, and the hover preview is `useCardPreview`.** Collection renders `VirtualCardGrid`, whose tile hover is a lift/scale/glow and *no* shimmer sweep — the shimmer lives in `CardComponents.module.css`, a grid Collection does not use; don't copy tile styling from there. The large hover enlargement is the shared `components/deckBuilder/useCardPreview` hook (cursor-following, transform-positioned, touch-aware). Checked 2026-09-09: that preview has never existed on Collection/binders — `VirtualCardGrid.jsx` has never contained the string in any commit — so deck-style surfaces have it and inventory surfaces do not.
- **The card list is `unique=prints`, and a Printings filter decides what shows** (All, the default since 2027-01-01 · One per card · Base · Special). Mechanic counts say "printing" only when the shown list really has several printings of a card. `unique=cards` hid two of Gleaming Splendor's three printings in The Hobbit. `isSpecialPrinting()` is validated against that set's 321 printings and must not be loosened: `frame_effects` alone is **not** a special marker — `legendary` (116 prints) and `enchantment` (33) describe the card's type, and the *base* Gleaming Splendor carries `enchantment`. The markers are `showcase`/`extendedart`/`inverted`/`etched`, a non-ordinary `border_color`, `full_art`, `promo`, `variation`. The rule leaves exactly one base printing for 192 of 193 cards; the exception (Smaug the Magnificent, two ordinary printings) is why "base" is a filter and **not** a way to pick one printing per card — that is the lowest collector number.
- **Prices come from our own `card_prices`, one query per set code**, folded into the Scryfall-shaped `prices` object so `getPrice`/`formatPrice` and the user's `price_source` work unchanged. Not from the Scryfall payload (`slimSpoilerCard` drops it): a card must not show one number here and another in the collection. Coverage is effectively a *released-set* feature — measured 2026-09-09, The Hobbit 321/321 priced vs Star Trek 9/135 — so an unpriced spoiler is normal. Price sorts sink unpriced cards to the bottom of **both** directions; treating absent as 0 buries the genuinely cheap cards on "low to high".
- **A tile that opens a hover preview must not carry `title`.** The native tooltip fires on the same hover and lands on top of the image; use `aria-label`. Same bug and same fix as 6a8be86 in the build assistant.
- **Rarity/colour/type counts are filters in a rail, not statistics in panels.** The first draft stacked them full-width above the grid, which pushed the first card below the fold to show numbers nobody could act on. The rail is sticky beside the grid and collapses to a `Filters` panel below 900px. Rarity colours come from `src/lib/rarity.js` — the one source shared with `CardComponents.jsx`; do not re-pick hexes locally.
- **Data is live Scryfall, never `card_prints`/`oracle_cards`.** Those hold released prints; a spoiler is by definition a card that has no row there yet. Scryfall adds each card to its unreleased set as it is previewed, so `e:<code>` *is* the spoiler feed — there is no ingestion job of ours to keep alive. Sets cache 6 h in `localStorage`, a set's cards 15 min in `sessionStorage` (slimmed by `slimSpoilerCard` first — a full Scryfall card is ~6 KB and a 500-card set would not survive the round-trip).
- **`set.card_count` and the spoiler page's own count are different numbers.** `card_count` is printings currently in Scryfall (135 for Star Trek); the page counts distinct cards (91). Both are labelled for what they are — never present one as the other.
- **A mechanic is "new" when nothing printed it before this set**, measured with `keyword:"X" -e:<code> date<<release>` per mechanic (cached 7 days, per user in `localStorage`). A frozen list of known keywords was rejected: it ages, and last year's mechanics would read as new forever.
- **Universes Beyond sets put flavor ability names in Scryfall's `keywords`.** Final Fantasy reports 108 of them ("Blizzaga", "Selfie Shot", "GOOOOAAAALLL!"), 67 postdating the established list, against 1 for Star Trek. They are genuinely new, so no list can filter them — `MAX_MECHANIC_LOOKUPS = 12` is what bounds them, and candidates are ordered by in-set card count so the budget goes to the likeliest real mechanics (a set mechanic is on many cards; a flavor name on two or three). Do not raise the cap without re-checking a UB set.
- **Only keywords that could be new are looked up** (`src/lib/establishedKeywords.js`). One search per keyword × 25-40 keywords is what trips Scryfall's rate limit, and almost none of them can change the answer: a keyword printed before the set cannot be new to it. The list is 522 keywords first printed before `ESTABLISHED_BEFORE` (2024-01-01), generated from our own `card_prints` — it cuts Star Trek from 25 lookups to 2. Going stale costs an extra lookup, never a wrong answer, because a keyword only ever moves from new to established; a list of *known* keywords used to decide novelty directly has the opposite failure and is still rejected.
- **A rate-limited Scryfall reads as a CORS/network error, not a 429.** The error response carries no CORS headers, so the browser refuses it and `runScryfallRequest`'s retry loop treats it as transient — one refused lookup becomes four, each extending the cooldown. Novelty lookups therefore pass `retries: 0` to `sfGetOrStatus` and the loop **stops at the first unanswered lookup** rather than walking the remaining keywords into the same wall.
- **A failed lookup is not a zero.** `/cards/search` answers **404** when nothing matches — a real answer, and the one that means "new" — while a 429/5xx/offline is *no answer*. `sfGet` returns null for both, so this path uses `sfGetOrStatus` and returns null on anything but a 404; null is left unflagged and **uncached**, so it retries. Reading a failure as zero labelled Ward new on The Hobbit (321 cards → enough lookups to hit the rate limit) and cached that for a week. For the same reason the lookups run **one at a time**, never `Promise.all`.
- `mechanicReminderText()` pairs a keyword with its printed reminder text, and **distance alone gets this wrong** — "Vigilance, ward {2} (Whenever this creature becomes the target…)" hands Vigilance the text belonging to Ward. Two narrower rules are used, both checked against a real set: adjacency (keyword + its own argument + optional punctuation + the parenthesis), else a wider gap only when the reminder restates the keyword (how ability words read). Do not loosen this back to a plain proximity match.
- **A card opens in the shared read-only `CardDetail`** (Prices, Rulings, Legality, Prev/Next through the visible grid via `useCardDetailNav`), the same modal as Card Lookup. It replaced a set-page-only popup (2027-01-01) that showed only image, rules text and rarity/number/artist, because the slimmed list carries no legalities or links. CardDetail fetches the full Scryfall card on open (one cached request per card, Scryfall has unreleased cards too) and keeps the `card_prices` overlay. The wishlist picker and Scryfall's preview credit go in its `actions` footer.
- Adding a spoiled card to a wishlist goes through `addMissingToWishlist`, which inserts the missing `card_prints` row on the way through — no special-casing for unreleased cards.

### Wishlist Rules

Wishlists are not part of owned collection inventory.

**Sharing is retired:** wishlists no longer have a Share action — it was removed from `ListBrowser` (Lists.jsx) along with the deck/binder Share buttons. Collaborative wishlist sharing via `/share/:token` was replaced by the per-user **Trade Post** (`/trade/:username`, in Trading). `Share.jsx` early-returns for a `list`-type folder and only shows a "Wishlist sharing has moved — ask the owner for their trade post link" notice; it no longer renders items or claim state. The old `get_shared_wishlist(token)` / `toggle_wishlist_claim(...)` RPCs and `list_items.claimed_by`/`claimed_at` are dead paths — don't re-wire a folder Share button to them. To let others see what someone wants, point them at the Trade Post.

**Auto-sync with collection** (`src/lib/wishlistSync.js`): `removeAcquiredFromWishlists()` drops a wishlist item when its exact print+foil is acquired (wired into AddCardModal + ImportModal collection saves, dispatches `av:wishlist-updated`); wishlist imports skip cards already owned by name (`findOwnedCardNames()`).

- Wishlist browsing should match binder/deck browsing for view toggles, selection styling, and bulk actions.
- Wishlist bulk move must only allow destinations of type `list`.
- Wishlist grid rendering should use the shared binder-style `CardGrid`, not a separate wishlist-only grid implementation.
- `list_items` access is folder-owned: inserts and policies should derive ownership from the parent folder, not rely on a caller-supplied `list_items.user_id`.

### Selection And Quantity Semantics

- Bulk selection counts should use selected copy count when `selectedQty` is available, not just distinct card rows.
- In quantity adjusters, pressing `-` at `1 of N` should deselect that card entirely.
- In collection, expanded per-folder tiles must use folder-specific quantity from `folder_cards.qty` for badges and selection totals instead of merged collection quantity.

### Routing

React Router v7. `BrowserRouter` in `src/App.jsx` uses the default basename (`/`) — the site is served from the root of `deckloom.app`.

**Public routes** (outside `PrivateApp`): `/legal`, `/terms`, `/privacy`, `/storage`, `/credits`, `/delete-account`, `/share/:token`, `/trade/:username`, `/d/:id`, `/sets`, `/sets/:code`, `/join/:code`, `/join-tournament/:code`.

**Private routes** (require auth): all others, wrapped in `PrivateApp`.

Full route map:
```
/                        → Home.jsx
/collection              → Collection.jsx
/decks                   → Folders.jsx (type=deck)
/binders                 → Folders.jsx (type=binder)
/lists                   → Lists.jsx
/trading                 → Trading.jsx
/stats                   → Stats.jsx
/life                    → LifeTracker.jsx
/tournaments             → Tournaments.jsx
/settings                → Settings.jsx
/help                    → Help.jsx
/rules                   → Rulebook.jsx
/admin                   → Admin.jsx  (admin_users only)
/builder                 → Builder.jsx
/builder/:id             → DeckBuilder.jsx
/builder/:id/playtest    → DeckGoldfish.jsx (deck playtester)
/scanner                 → Scanner.jsx
/profile/:username       → Profile.jsx (public)
/d/:id                   → DeckView.jsx (public deck shortlink)
/sets                    → UpcomingSets.jsx (public release calendar; ?tab=released = released-set archive)
/sets/:code              → SetSpoiler.jsx (public per-set spoiler page)
/join/:code              → JoinGame.jsx (public)
/join-tournament/:code   → JoinTournament.jsx (public)
/share/:token            → Share.jsx (public)
```

A linked collection deck navigates to `/builder/<linked_builder_id>` rather than `/deck/<id>`.

### CORS-restricted third-party APIs

- **EDHREC** needs no proxy: `json.edhrec.com/pages/` sends `Access-Control-Allow-Origin: *` and is fetched directly in all environments.
- **Recommendation metadata** (images, rules text, print identity, legalities) comes from the `get_recommendation_card_metadata(text[])` Supabase RPC, not Scryfall's card API. Rankings still come from EDHREC/Recommander. `oracle_cards` stores legalities once per `oracle_id` and is refreshed weekly by `scripts/sync-oracle-cards.mjs` from Scryfall's bulk export.
- **Deck URL imports** (Archidekt, Moxfield, Goldfish) go through the Cloudflare Worker at `deckloom.app/api/import/<source>/<id>` in all environments (strict source/id validation in `cloudflare/og-worker/worker.js`). Archidekt and Moxfield work; **MTGGoldfish blocks server-side fetches** with a Cloudflare JS challenge — its import fails with a message steering users to paste the decklist.
- **Commander Spellbook combos**: every caller goes through `lookupCombos()` (`src/lib/comboLookup.js`). Dev uses the `/api/combos` Vite proxy (the only proxy left in `vite.config.js`); prod uses the worker's `POST deckloom.app/api/combos` (`cloudflare/og-worker/combos.js`: body rebuilt to `{ commanders ≤4, main ≤250 }`, answers cached 1 h by body hash). There is no fallback: the old `combo-proxy` Supabase Edge Function (unauthenticated, on the shared Edge Function quota) was undeployed on 2026-12-14 and its source deleted, so a failed lookup reports as failed.

---

## Key Files

| File | Role |
|---|---|
| `src/icons/index.jsx` | **Unified icon system** — SVG icons; single source of truth for iconography |
| `src/lib/db.js` | IDB layer — all local reads/writes |
| `src/lib/scryfall.js` | Scryfall metadata/image cache + batch lookup helpers |
| `src/lib/sharedCardPrices.js` | Overlays shared Supabase daily prices onto cached Scryfall card data |
| `src/lib/priceColumns.js` | `card_prices` column → `prices` key map (`PRICE_SELECT`, `priceRowToPrices`) — the one place a new price column is wired |
| `src/lib/filterWorker.js` | Web Worker: filter + sort logic |
| `src/lib/queryClient.js` | TanStack React Query client (staleTime 5m, gcTime 30m, `networkMode: 'offlineFirst'` — serves cached data first, still fetches) |
| `src/lib/collectionFetchers.js` | Supabase fetch helpers for cards/folders; `isGroupFolder()` |
| `src/lib/idbQueryBridge.js` | `hydrateCollectionQueriesFromIdb()` — seeds React Query cache from IDB at startup |
| `src/lib/deckData.js` | `fetchDeckCards()` from `deck_cards_view`; `mergeAllocationRows()` |
| `src/lib/deckAllocationPlanner.js` | Plans which owned card rows to assign when linking a builder deck |
| `src/lib/exportUtils.js` | `cardsToCSV()` — Manabox-compatible CSV export |
| `src/lib/admin.js` | `isCurrentUserAdmin()` — checks `admin_users` table |
| `src/lib/analytics.js` | Cloudflare Web Analytics beacon injection — prod host only, never native; cookieless so intentionally not consent-gated |
| `src/lib/consent.js` | GDPR consent preferences (necessary/analytics/marketing/preferences) stored in localStorage |
| `src/lib/upcomingSets.js` | Release calendar + spoiler feed for `/sets` — set selection/grouping, countdowns, spoiler summary, mechanic extraction and novelty, Scryfall fetchers with their caches |
| `src/lib/publicUrl.js` | `getPublicBaseUrl()`, `getPublicAppUrl(path)` — prod/dev URL helpers (Capacitor-aware; prod origin = `https://deckloom.app`) |
| `src/lib/nativeAuth.js` | Capacitor OAuth: `isNativeApp()`, `openNativeOAuth(provider)`, `registerNativeAuthDeepLinkHandler()`; PKCE flow via `deckloom://auth/callback` |
| `src/lib/tournament.js` | Tournament logic: formats, structures, standings, result recording |
| `src/lib/networkUtils.js` | `isNetworkLikeError()`, `createOfflineError()` |
| `src/scanner/DatabaseService.js` | Hash-pack orchestrator: manifest → IDB blob cache → same-origin fetch; feeds chunks to the match worker; sync fallback matcher |
| `src/scanner/hashPack.js` | Binary hash-pack format (encode/decode/`HashPackStore`, format v3 adds the tile section); image URLs derived from scryfall id — shared with Node build script |
| `src/scanner/matchCore.js` | LSH band index + ranking over packed hash arrays (incl. dormant best-k-of-G² tile blend) — shared by worker and main-thread fallback |
| `src/scanner/tileHash.js` | Per-tile art hashes (`computeTileHashes`) — v8 experiment, dormant (`TILE_GRID = 0`; harness showed margin regression); shared by client, seed script, and grid harness |
| `src/scanner/hashFusion.js` | Multi-frame per-bit majority hash fusion — CardScanner's fused-match rescue |
| `src/scanner/packLoader.js` | Manifest/chunk fetch + IDB blob caching (`scanner_pack` store); same-origin on web and native alike (`server.url` → deckloom.app) |
| `src/scanner/prefetch.js` | Idle-time warmup (app shell): pack chunks → IDB; gated on prior scanner use |
| `src/scanner/visionCore.js` | Pure-JS vision primitives (replaced OpenCV.js): Canny, contours, approxPolyDP, minAreaRect, perspective warp, INTER_AREA-equivalent resize |
| `src/scanner/ScannerEngine.js` | Card pipeline over visionCore: 4-pass quad detection + scoring, warp, art/reticle crops, 180° rotation, pHash variants — pure, canvas-free |
| `src/scanner/visionWorker.js` | Runs the whole vision pipeline off the main thread; holds the current warped card between hash batches |
| `src/scanner/visionClient.js` | Main-thread handle on visionWorker (transferable frames); synchronous main-thread fallback |
| `src/scanner/hashCore.js` | Pure-JS pHash core: precomputed DCT cosine table, CLAHE, percentileCap, Hamming distance — shared with seed script |
| `src/scanner/constants.js` | Shared card/art dimensions: `CARD_W=500, CARD_H=700, ART_X=38, ART_Y=66, ART_W=424, ART_H=248` + `TILE_GRID` (0 = tiles off; see comment there for the harness verdict) |
| `scripts/scanner-grid-harness.js` | Tile-grid A/B experiment: real Scryfall renders + simulated capture degradation → measures lookalike margins per grid (verdict: tiles regress; keep off). Frozen — keeps its own copy of the degradation helpers |
| `scripts/lib/scanner-harness-core.mjs` | Shared harness plumbing: Scryfall fetch/image cache, seeded RNG, the capture-degradation model, and the scenario lists both newer harnesses and the preview import |
| `scripts/scanner-color-harness.js` | Per-channel RGB vs saturation A/B (verdict: not worth +11.5 MB; RGB only wins on white balance) |
| `scripts/scanner-gate-harness.js` | Acceptance-gate A/B, fixed thresholds vs z-score; probes held-out cards so false accepts are measurable (verdict: affordable z variant loses 15 pts of true-accept) |
| `scripts/scanner-degradation-preview.js` | Dumps the degradation scenarios as labelled PNG contact sheets (full frame + art crop) so the simulation can be judged against real captures |
| `scripts/scanner-pipeline-harness.js` | Full scan path (synthetic frame → real `detectCardCorners` → warp/reticle → crop-variant ladder → stability vote → acceptance) against the **real 111k pack**. Detection numbers are trustworthy; hash-match difficulty is NOT (probes are self-matches) |
| `src/scanner/scanLog.js` | In-memory ring buffer of the per-scan `[scan]` diagnostic lines, surfaced in the scanner's settings panel for admins only |
| `src/scanner/CardScanner.jsx` | Full-screen scanner UI: camera, auto-scan loop, targeting reticle, stability buffer, settings panel, match basket |
| `src/pages/Scanner.jsx` | Route wrapper for `CardScanner` at `/scanner` |
| `scripts/generate-card-hashes.js` | Node.js seed script (pipeline v7): Scryfall bulk → hashes (art/color/full, incl. DFC back faces) → writes `public/scanner/hashpack/` directly. The pack is its own incremental state — no Supabase involved. Crash-safe checkpoints every 8k rows |
| `src/scanner/hashCard.js` | Seed-side hash computation from a perfect 500×700 card render (art/color/full; tiles only when `TILE_GRID > 0`) — shares the exact 32×32 area-resize with the live scanner |
| `src/lib/fx.js` | EUR↔USD conversion via frankfurter.app (6 h IDB cache) |
| `src/lib/valueSnapshots.js` | Daily collection-value snapshots (`collection_value_snapshots`, 1 row/user/day): `recordCollectionValueSnapshot()`, `fetchValueHistory()`, `computeValueDelta()` — powers Stats "Value Over Time" |
| `src/lib/setCompletion.js` | Set-completion missing-cards view: `fetchSetCards()` (Scryfall, session cache), `computeMissingCards()`, `missingCostTotal()`, `addMissingToWishlist()` |
| `src/lib/deckBuilderApi.js` | Deck builder helpers + external API calls |
| `src/lib/deckMeta.js` | `FORMATS`, `parseDeckMeta()`, `serializeDeckMeta()` — split out of deckBuilderApi (which re-exports them) so first-load modules don't pull the builder API into the entry bundle. Import from here in anything on the app-shell path; `Auth.jsx` lazy-imports deckBuilderApi for the same reason |
| `src/lib/sanitizeHtml.js` | Allow-list sanitiser for the admin changelog HTML (`app_config.changelog`), applied on Home render and in the Admin bullet editor. Never render admin- or user-authored HTML without it |
| `src/lib/deckSync.js` | Linked deck sync: `getLinkedDeckIds()`, `getSyncState()`, `withLinkedPair()`, `clearLinkedPair()`, `writeSyncState()`, `normalizeBuilderCards()` |
| `src/lib/deckLegality.js` | `getCardLegalityWarnings()` — format legality + commander color identity checks |
| `src/lib/deckCommanderRules.js` | Commander text that changes deckbuilding — Rulebreaker (MBC) exemptions + chosen-color commanders: `getCommanderRuleContext()`, `offColorIdentity()` — the one place an off-color decision is made |
| `scripts/sync-oracle-cards.mjs` | Weekly Scryfall bulk-data sync into `oracle_cards`; supplies legality data for recommendation enrichment without runtime Scryfall API calls |
| `src/lib/commanderBracketRules.js` | Dated Commander Brackets rules (`BRACKET_RULES_ID = 'wotc-2026-12-14'`): per-bracket limits incl. the Permanent Fast Mana subset cap, and the categorised 59-card Game Changers list. Ships in the bundle, never fetched — Scryfall's `is:gamechanger` can't say which cards are fast mana. A rules update changes this file and its pinning test |
| `src/lib/commanderBracket.js` | Commander Bracket estimator (December 2026 rules): `analyzeBracket()` (Game Changers 1–3/4–6/7+ → B3/4/5, Permanent Fast Mana 1–3/4+ → B4/5, two-card combos → B4, more than one extra turn → B4, MLD → B5), `fetchGameChangerNames()` (returns the bundled list; evicts the retired `arcanevault_game_changers_v1` Scryfall cache). UI: `components/BracketBadge.jsx` — clickable pill in the DeckStats pills row (popover with reasons, flagged cards, combo check, manual 1–5 override, and a "Legacy B4 Optimized" review note for a pre-December manual choice). Auto Build (`BuildAssistant`) enforces the target bracket's caps as deck-wide running totals (`bracketFactsFor` / `breachesBracketTarget` / `fitsBracketTotals` in `deckBuildAssistant.js`: deck + this run's picks, only the allowances a card spends), has no Game Changer top-up pass, and for a Bracket 1–3 target checks the finished list with Commander Spellbook and removes a piece the run added from any two-card combo (`planTwoCardComboDrops`); a failed lookup is reported, not ignored. `DeckStats` accepts `showBracket` + `combos` + `bracketLegacy` props; DeckBuilder passes `showBracket={isEDH}`. Stored choices: `resolveBracketChoice(state, meta)` → `{ declared, legacy }` and `bracketEstimateNeedsWrite()` are the only readers of `deck_bracket_state` and the description mirror. Brackets are defined for Commander only: Oathbreaker, Brawl and Standard Brawl numbers are labelled *Unofficial* everywhere they show (`isUnofficialBracketFormat`, `deckBracketSummary().unofficial`, BracketBadge's `unofficial` prop) |
| `src/lib/assistantBinders.js` | Build Assistant **budget and availability**: binders the player skips (a trade binder, cards set aside to sell), stored per device and account in localStorage (`deckloom:assistant-skip-binders:<userId>`, no migration); the owned pool reloads when the Binders menu closes. Copies in a skipped binder count as *owned elsewhere*, like an allocation to another deck. `binderStockByName` (`deckBuildAssistant.js`) counts copies per name as free (usable binders, plus the deck's own collection allocations via the `linkedDeckId` prop) or other, and `buildBuyList(deckCards, stock)` splits every deck copy into free / owned elsewhere / missing, basics included (basics are counted but kept off the copied buy list and TCGplayer link). The **total budget** (*Spend* menu, also inside Tune) caps what one Auto Build run or one Tune proposal adds that isn't free in your binders, as a running total like the bracket caps (`fitsSpendLimit`): the fill, the engine pass and the combo pass all count against it, cuts are not credited back, a card owned only elsewhere costs its price, unpriced cards are refused, basics aren't counted, and 0 means build only from free cards. It sits alongside the per-card cap, not instead of it |
| `src/lib/assistantFormat.js` | Build Assistant format context: `assistantFormat(id)` → deck size, command slots (Oathbreaker 2), role template scaled to the playable slots with per-format lands, land floor, EDHREC page, and whether Commander-only providers (Recommander, Spellbook combo completion) apply. Outside Commander a card needs its own format legality key (`isLegalInAssistantFormat`), loaded by name for the owned pool; a missing key never falls back to Commander legality. DeckBuilder passes `format` and, for Oathbreaker, the planeswalker alone as the commander |
| `src/lib/deckTuning.js` | **Tune deck** (plan §6.5): `planDeckTuning()` pairs swaps for a complete deck toward one of four goals — *Stronger here* / *Softer here* (stay in the bracket the owner plays: declared, else estimated) and *Move up* / *Move down* (from the estimate to a chosen bracket). Move down cuts every blocker of the destination's limits (`bracketBlockers`: land denial, extra turns, combo pieces before the caps, then Permanent Fast Mana, then Game Changers, weakest first) and replaces each with a same-role card carrying no bracket marker, a plain one (no tutor or fast mana) first; softer replaces combo pieces, extra turns, tutors and fast mana with plain cards; stronger/up swap by recRank gain (≥ `MIN_STRENGTH_GAIN`), never cutting a card with no ranking data, a combo piece or a basic, and never lowering the estimate (the deck's own Mana Vault is not traded for a higher-ranked Mind Stone). **Move up first adds the Game Changers the destination needs** (`planBracketAnchors`): strength gain alone never got there, because the biggest gains are staples (2027-01-02, 19 precons: 0 of 102 first batches moved the estimate, 7–40 accepted swaps before it did). It takes the shorter route (B3: 1 GC; B4: 4 GCs or 1 Permanent Fast Mana; B5: 7 or 4), strongest first, in place of the weakest same-role card, as one indivisible set like a move down's cuts, and never climbs with land denial or extra turns. Upgrades fill the rest of the batch; a pool without enough Game Changers says so. The command zone and kept cards are never cut. UI: `components/deckBuilder/TuneDeckPanel.jsx`, an overlay in the Build Assistant, opened by the editor's own *Tune Deck* button beside Build Assistant (desktop header, side panel and phone toolbar; any Commander deck, builder or collection — a collection deck's copy is likewise an unlinked private builder deck and never touches inventory) or the assistant's footer *Tune deck* on the Summary step, which ranks deck and pool with the assistant's own `rankOf`. **The only write is a new private builder deck** (`handleSaveTunedCopy` in DeckBuilder: `planCopyRows`, `makeTunedCopyMeta` — unlinked, private, bracket back to Auto, every incoming printing resolved before anything is created); the open deck is never changed. When the target forbids two-card combos the finished list is checked with Spellbook first (`lookupCombos` directly, so the live combo state is untouched) and a failed check blocks the save; a move up/down is also blocked by any pair left in the list (one the deck already had included, since Tune can only cut pairs it was shown), staying in a bracket only by pairs the swaps bring in. Repeated incoming copies (two basic fillers) are one row with their combined qty. **On someone else's public deck** (`/d/<id>`, signed-in viewers, Commander-family formats) the *Tune a Copy* button opens the Build Assistant in `tuneOnly` mode — just the panel (`embedded`), no add/remove/fill actions — over the viewer's own collection and settings (`/d/:id` is outside `PrivateApp`, so `SignedInSettings` in `App.jsx` mounts a `SettingsProvider` there for a signed-in viewer — without it `price_source` and `new_decks_public` read as the defaults); in `tuneOnly` mode the assistant first runs `refreshLocalCollection(userId)` (`collectionFetchers.js`: card sync, folders, binder and deck placements into IDB, cached folders the server no longer has dropped) and builds the owned pool from the snapshot it returns, since `/d/<id>` can be the viewer's first page on a browser; the save is the same `saveTunedDeckCopy` (`src/lib/tunedDeckCopy.js`, shared with the builder, with `copiedFrom` set), loaded on save. The name→printing resolver both use is `prepareAutomaticDeckRows` in `src/lib/deckAutomaticRows.js`. **In place** (the owner's own Commander builder deck only, never a collection deck or someone else's): *Apply to this deck* sends the swaps to the `apply_deck_tune` RPC (`src/lib/tuneApply.js`: `planApplyRows` cuts with the quantity each row must still hold, an incoming basic tops up its surviving main-board row, new cards resolved like a copy) and the server applies them in one transaction, refusing everything if a cut row changed since the preview. It keeps **one undo per deck** (`deck_tune_undo`), offered on the apply toast and as More → *Undo last tune*; `undo_deck_tune` restores the exact rows (ids, quantities, categories) only while a digest of the deck's rows still matches the one taken after the apply, i.e. until the deck is next edited. The client mirrors that digest with `deckUndoSignature` to hide the menu item after an edit. After an apply or undo DeckBuilder reloads the list from the server (`reloadDeckCardsFromServer`); a linked pair's collection half is not touched, so the builder's sync review shows the drift |
| `src/lib/importFlow.js` | Import pipeline: `parseImportText()`, `resolveImportEntries()`, `summarizeImportRows()`, `aggregateResolvedRows()`, `fetchPaperPrintings()` |
| `src/lib/csvParser.js` | Manabox CSV → cards + folders |
| `src/lib/cardSearch.js` | Name-based card search from our own tables: `searchCardNames()` (ranked `search_card_names` RPC over `oracle_cards`), `fetchPrintingsByName()`/`fetchPrintingsForNames()` (`card_prints`, newest first, shared prices attached), `searchCardArt()` (distinct artworks via the `search_card_art` RPC — **no** Scryfall fallback). Every other entry point falls back to the equivalent Scryfall query on error/empty. Used by AddCardModal, scanner manual search + printing picker, Trading want-list, Home autocomplete, CardArtPicker |
| `src/components/CardArtPicker.jsx` | Shared background-art picker modal (binders, wishlists, profile header) — searches `card_prints` for distinct artworks, incl. both faces of double-faced prints |
| `scripts/lib/print-sync-core.mjs` | Pure helpers for the daily card_prints sync (`shouldInsertPrint`, `buildPrintRow`); tested in `src/lib/printSyncCore.test.js` |
| `src/components/CardComponents.jsx` | `FilterBar`, `CardDetail`, `CardGrid`, `EMPTY_FILTERS`, `applyFilterSort`, `BulkActionBar` |
| `src/components/VirtualCardGrid.jsx` | Virtualised card grid (@tanstack/react-virtual) |
| `src/components/UI.jsx` | Shared UI primitives: `Button`, `Input`, `Modal`, `SectionHeader`, `Select`, `Badge`, `EmptyState`, `ErrorBox`, `ProgressBar` |
| `src/components/ToastContext.jsx` | `ToastProvider` + `useToast()` — action toast notifications (success/error/info, auto-dismiss 3.2 s) |
| `src/components/SetupWizard.jsx` | `SetupWizardProvider` + `useSetupWizard()` — first-time setup flow (fires once, gated by `user_metadata.setup_completed`) |
| `src/components/Layout.jsx` | Main app shell: glass-pill floating navbar, desktop sidebar nav, mobile bottom tabs |
| `src/components/AddCardModal.jsx` | Add card modal: camera scan or manual search + queue |
| `src/components/ImportModal.jsx` | Bulk import wizard: CSV / txt / paste, for binders/decks/wishlists |
| `src/components/ExportModal.jsx` | Export collection/deck/binder as Manabox-compatible CSV |
| `src/components/SettingsContext.jsx` | `SettingsProvider` + `useSettings()` + `THEMES` + `PREMIUM_THEMES` + `DEFAULT_BENTO_CONFIG` |
| `src/components/Auth.jsx` | `AuthProvider` + `useAuth()` + `LoginPage` |
| `src/pages/Collection.jsx` | Main collection browser (IDB-first, worker filter) |
| `src/pages/Home.jsx` | Dashboard — collection snapshot, card lookup, recently viewed, changelog news |
| `src/pages/Folders.jsx` | Binders index + `FolderBrowser` (inline grid/list view toggle, `BinderListView`) |
| `src/pages/Lists.jsx` | Wishlists index + `ListBrowser` (inline list/grid view toggle, `WishlistGrid`) |
| `src/pages/Builder.jsx` | Builder deck index — deck tiles with art backgrounds, linked-pair sync badges, select mode |
| `src/pages/DeckBuilder.jsx` | Full deck builder UI at `/builder/:id` — card list, boards, import, linked sync |
| `src/pages/DeckBuilder.module.css` | Styles for DeckBuilder — do not confuse with `DeckView.module.css` |
| `src/pages/DeckGoldfish.jsx` | Deck playtester at `/builder/:id/playtest` |
| `src/pages/DeckBrowser.jsx` | Card browser inside a deck — list/stacks/grid/text/table views |
| `src/pages/DeckView.jsx` | Shared deck view page (collection decks + builder decks); public shortlink at `/d/:id`. Data and actions only: since 2026-12-16 it always renders `FantasyDeckView.jsx` (the former opt-in `?style=fantasy` layout, now the only one; old `?style=` links still open it and share links carry no parameter) |
| `src/pages/DeckView.module.css` | Styles for DeckView — do not confuse with `DeckBuilder.module.css` |
| `src/pages/UpcomingSets.jsx` | Public set index at `/sets` — Upcoming tab (announced sets, companion products nested under their parent) and Released tab (every released paper set by year, searchable) |
| `src/pages/SetSpoiler.jsx` | Public spoiler page at `/sets/:code` — card grid, rarity/colour/type breakdowns, mechanics with new-mechanic detection, card detail + add to wishlist |
| `src/pages/Profile.jsx` | Public user profile at `/profile/:username` — bento-grid layout (bio, stats, deck showcase) |
| `src/pages/Admin.jsx` | Admin panel at `/admin` — feedback triage, users, premium grants, deletions, changelog editor; requires `admin_users` membership |
| `src/pages/Settings.jsx` | Dedicated settings page at `/settings` |
| `src/pages/Rulebook.jsx` | MTG comprehensive rulebook browser at `/rules` — category/section/rule search |
| `src/pages/Tournaments.jsx` | Tournament manager at `/tournaments` — multiple formats/structures, standings, stored in localStorage |
| `src/pages/Trading.jsx` | Trade value comparison at `/trading` — match collection cards against a want list |
| `src/pages/Stats.jsx` | Collection analytics |
| `src/pages/LifeTracker.jsx` | Multiplayer life tracker — pre-game setup, game screen, player-settings overlay, commander damage, lobby |
| `src/pages/LifeTracker.module.css` | Styles for LifeTracker |
| `src/pages/JoinGame.jsx` | Public route `/join/:code` — join a multiplayer lobby |
| `src/pages/JoinTournament.jsx` | Public route `/join-tournament/:code` — join a tournament |
| `src/pages/Share.jsx` | Public route `/share/:token` — view a shared deck/folder |
| `src/components/FeedbackModal.jsx` | Bug report / feature request modal |

---

## Patterns & Conventions

### CSS Modules & visual design → **[DESIGN.md](DESIGN.md)**

Every page and major component has a paired `.module.css`.

**All UI/UX conventions live in [DESIGN.md](DESIGN.md)** — design tokens (colour, surfaces, type, controls, labels, motion), the `UI.jsx` primitives, buttons, chips vs buttons, control rows, menus/modals/tabs, icons, toasts, the CSS rules that prevent real bugs, and a measured list of where the app currently violates its own conventions.

Read it before writing any CSS. A few rules that bite hardest:

- **Never** hardcode `rgba(255,255,255,0.X)` for borders/backgrounds — invisible on light themes. Use `var(--s-border)` / `var(--s-border2)` / `var(--s-medium)`.
- **Never** hardcode a size a token covers — `--control-*` for controls, `--label-*` (via `src/styles/typography.module.css`) for uppercase labels.
- Any `Select`/`ResponsiveMenu` inside a `Modal` **must** pass `portal`, or it gets clipped.
- One selector, one definition — duplicates merge per-property and leak silently.
- Override primitives via **specificity** (parent-scoped), never stylesheet order — modules build into separate chunks.

### Component Conventions

- Pages load their own data (IDB-first, Supabase fallback).
- Skeleton loaders use CSS shimmer animation (`@keyframes shimmer`).
- All monetary displays go through `formatPrice()` — never format manually.
- `CardDetail` locks `document.body.style.overflow = 'hidden'` while open and restores it on unmount — do not add a second scroll lock elsewhere.
- All top-level page wrappers use `<div className={styles.page}>` with the dot-grid background.

### Toast Notifications

`useToast()` from `src/components/ToastContext.jsx` provides `showToast(message, opts)`. Options: `tone` (`'success'` | `'error'` | `'info'`, default `'success'`), `duration` (ms, default 3200). Max 3 toasts shown simultaneously (oldest dropped). Use for user-facing feedback after mutations — do not use `alert()`.

### Shared UI Primitives (`UI.jsx`)

`src/components/UI.jsx` exports reusable primitives: `Button`, `Input`, `Modal`, `SectionHeader`, `Select`, `Badge`, `EmptyState`, `ErrorBox`, `ProgressBar`, `ResponsiveMenu`, `DropZone`. Prefer these over one-off implementations — see [DESIGN.md](DESIGN.md) for variants, sizes, and the portal rule.

### Setup Wizard

`useSetupWizard().open()` triggers the first-time setup modal manually (e.g. from Settings). It auto-opens once per user on first login if `user.user_metadata.setup_completed` is falsy. Gated by localStorage key `arcanevault_setup_done`.

### Admin Access

The `/admin` route is only useful to users listed in `admin_users` with `active = true`. `isCurrentUserAdmin(userId)` in `src/lib/admin.js` performs this check. The `Admin.jsx` page does its own guard and shows nothing if the check fails.

### Profile Page

`Profile.jsx` renders public bento-grid profiles at `/profile/:username`. Blocks are defined by `BLOCK_DEFS` and ordered/toggled via `profile_config` in `user_settings`. Deck showcase block pulls from `shared_folders`/public decks. Edit mode is only available to the profile owner.

### Add Card Modal (`AddCardModal.jsx`)

- Cards must always be saved to a **deck, binder, or wishlist** — the "Collection" destination tab has been removed. `canSave` requires `selectedFolder != null`.
- `folderMode=true` (used from Folders/DeckBrowser) pre-selects folder type and uses a searchable dropdown. `folderMode=false` (used from Collection) shows tab buttons for deck/binder/wishlist.
- `initialCardName` prop auto-triggers `selectCard()` on mount — used by `Scanner.jsx` when tapping "+ Add to Collection".

### Import Modal (`ImportModal.jsx`)

- Auto-detects format: if first line contains a comma and matches `/\bname\b/i` → Manabox CSV; otherwise → plain decklist (`4 Lightning Bolt`).
- For `list` type: upserts into `list_items` with conflict on `folder_id,card_print_id,foil` (rows are hydrated with `card_print_id` via `requireCardPrintIds` first).
- For binder/deck: upserts into `cards` then `folder_cards`.

### Select Mode & Qty Adjuster

- `splitState: Map<cardId, selectedQty>` tracks how many copies of each card are selected.
- First click on a multi-copy card → selects it with qty **1** (not all copies).
- `onAdjustQty(id, delta, totalQty)` increments/decrements, clamped to `[1, totalQty]`. No DB write until bulk action.
- `BulkActionBar` receives `selectedQty` (sum of selected copies) to show accurate copy count.

### useLongPress Hook

Long-press (500 ms) on any card enters select mode. **Always** destructure `onMouseLeave` from the hook result and merge manually — never spread `{...longPress}` after an explicit `onMouseLeave`:

```jsx
const { onMouseLeave: lpLeave, ...lpRest } = longPress
// then in JSX:
onMouseLeave={e => { myOwnLeaveHandler(); lpLeave?.(e) }}
{...lpRest}
```

### Card Scanner (`src/scanner/`)

#### Pipeline overview

The vision engine is **pure JS** (`visionCore.js` primitives + `ScannerEngine.js` pipeline) — no OpenCV, no WASM, no canvas inside the pipeline. Everything below `captureFrame()` runs inside **visionWorker** (driven via `visionClient`, which falls back to main-thread execution if Workers fail); matching runs in **hashMatchWorker**. The main thread only captures frames (canvas/video access) and orchestrates. Frames are posted to the worker with their pixel buffers in the transfer list (zero copy — every capture makes fresh ImageData).

```
captureFrame()  [main thread]
  → getFullImageData() — fresh full-res ImageData per call (1280×720 web / native JPEG via createImageBitmap)
  → small ImageData (640×360, GPU canvas.drawImage)

visionClient.detect(smallImageData, { quick })   [visionWorker]
  → 4-pass: adaptive Canny → fixed lo=5/hi=40 → CLAHE(2.0, 8×8) contrast boost → chroma gradient
  → quick=true runs pass 1 only (auto-scan probe)
  → corners in small-image coords; caller scales back to full-res (×2)

visionClient.loadWarped(fullImageData, corners)  → worker warps to 500×700, holds it as "current card"
visionClient.hashVariants(variants, { rot180 })  → art crops (ART 38,66,424×248) → usability check → 4 hash variants each

databaseService.findBestTwoWithStatsAsyncAll(queries)   ← match worker: LSH band index + Hamming distance

stability voting (up to STABILITY_SAMPLES=3 frames, SAMPLE_DELAY_MS=20)
```

**Auto-scan** runs a continuous cheap probe (`detect({ quick: true })`, ~10 Hz, `AUTOSCAN_PROBE_INTERVAL_MS`) and fires a full scan only after a card-like quad holds still for `AUTOSCAN_PROBE_STABLE` consecutive probes — an empty table never triggers full detection or hashing. There are no fixed miss/match cooldowns anymore; `AUTOSCAN_AFTER_SCAN_MS` paces attempts and the name+foil signature guard suppresses re-adding the card left in frame.

**Only the card leaving frame re-arms the duplicate guard** (`src/scanner/autoScanGuard.js`) — a quad-less run of `AUTOSCAN_GUARD_RELEASE_MS` (2 s) of probes, or the "Next Card" button. **A failed scan must never re-arm it.** A card sitting at the edge of `MATCH_ACCEPT_CEILING` alternates hit/miss/hit while completely stationary, so clearing the guard on a miss made every other match look like a new card: a device log (2026-08-08) shows one physical Vivi Ornitier added 4× and one Command Tower 3×, each repeat separated by a ceiling rejection of that same card at 94–99. The grace period matters too — the quick probe drops the quad on ~40–60% of attempts with a card still in frame, so a single quad-less probe is noise, not a pickup.

**Reticle fallback**: when no corners are found, `visionClient.loadReticle(fullImageData, vw, vh)` blind-crops the reticle region as the current card (manual scan only, not auto-scan).

**180° rotation fallback**: after each warp/reticle pass, if no decisive match, `rotateCard180(warpedCard)` is tried — catches cards held upside-down.

**Foil fallback**: `computeAllHashes` returns a `foilHash` alongside the standard one, re-hashed with `percentileCap(0.92)` (aggressive glare suppression); `matchAll` tries it when the standard query comes back weak. Does not affect stored DB hashes.

#### Scanner engines — CameraX + Dual AI by default (since 2026-12-31)

**Every account gets the best engine its device can run, with no choice shown** (`bestMode()` / `activeMode()` in `scannerModes.js`): **CameraX + Dual AI** (native live detection) in an Android app whose CameraX check passes, otherwise **Dual AI** (artwork match plus a collector-number reader: ML Kit in the APK, tesseract in browsers, the installed PWA and APKs without the plugin), and **Original** (everything above) only when neither reader loads. Simulator, 2,080 scans: CameraX + JS fallback 81% exact, Dual AI 73%, Original 56% (and the most wrong cards). The chain also applies mid-session: CameraX failing to bind drops to Dual AI on the snapshot camera (`cameraXFailed`), a reader that won't load drops to Original (`readerFailed`); only the admin gets a toast. The Android app opens no camera until the admin check and `checkCameraX()` have both answered (`resolvingEngine`), so it never starts the snapshot preview only to swap it for CameraX.

In a browser the Dual AI reader costs a one-time ~6 MB download (runtime-cached, never precached), and the scanner waits for it before the first scan. Browsers and the PWA have a **Camera** choice in Scanner Settings when more than one camera is listed (`enumerateDevices` after permission; device id in `localStorage` `arcanevault_scanner_camera`, per device because ids are per browser profile). A chosen camera that is gone or busy falls back to the default rear camera and keeps the choice. The Android app always uses its main rear camera (CameraX `DEFAULT_BACK_CAMERA`). The Scanner is offered on every device: desktop navbar, mobile menu, Home and Collection.

The admin can still pin an engine to benchmark it (Scanner Settings, stored per account in `localStorage` as `scanner-mode:<userId>`; `auto` or none = Automatic): Original, Hybrid and Learned (alternative edge detectors in `experimentalDetection.js`), Dual AI and CameraX + Dual AI. A pinned engine the device can't run steps down the same chain. A saved choice on any other account is ignored.

- **Collector reader.** `collectorStrip.js` projects a 480×192 grayscale strip of the bottom-left collector line straight from the camera frame (before the 500×700 warp). On Android it goes to ML Kit through `DeckloomCollectorPlugin.java` (bundled Latin model, nothing leaves the phone); if that plugin is missing, `createLocalReader()` runs tesseract.js-core in `collectorWorker.js` (~6 MB, runtime-cached, never precached). **A timed-out local read must not end the worker**: reloading the engine takes longer than one read's 1 s budget, so every later read would time out too. Jobs carry ids and a late answer is dropped; only a worker silent for 15 s is replaced. `parseCollector` is strict (one set code with a language marker, one 3–5 digit number, no digit substitution), and the log records only `textShape()` of an unparsed reading, letters masked to `A` and digits to `9`, never the text.
- **Evidence rules (`decideDual`).** Conflicting readings, a name conflict with the artwork, or a reading outside a locked set abstain. One reading never rescues an artwork miss: refining the printing or rescuing a miss needs readings from two frames with a visual score ≥ 0.90 (the verifier MLP in `verifierModel.js`; a similarity, not a probability), or two frames plus a matching title read. Two narrower rules came from a heavy-glare phone log (2026-12-29, 3 of 13 misses). A reading with visual < 0.5 (`MISREAD_VISUAL_FLOOR`) that names another card no longer causes a conflict when the scan also has a visually supported reading of the accepted artwork's card (Shark Typhoon at 73/30 with frc/44 at 0.998 had been refused over a glared frame's misread of fra/282 at visual 0). An unsupported reading of exactly the printing the artwork alone would pick (`newestPrinting`) is accepted as `newest same art`, the same result as no reading at all (Skrelv's Hive at 91/18 and 92/14). The verifier is not proof of a misread on its own: under glare it scored the right card's reading 0.02, so neither rule lets a low-visual reading choose a card. Change thresholds only with phone evidence.
- **Speed rules for the experimental ladder (2026-12-28).** A crop that cannot decide used to cost all ten crops upright and all ten again upside down, every frame: APK 897's misses spent 60 rounds, ~2 s. Experimental engines now try one crop each way, then the main crops of the closer orientation, then of the other, and the six marginal crops only for the closer one (at most 14 a frame; Original keeps its ladder as the benchmark). Both main sets stay on purpose: with a dark mat or steep tilt an upside-down card's first crop is not always the closer one, and dropping the far set lost 1% of upside-down scans in the simulator. The collector read starts after the first crop and is skipped when that crop is decisive and `hasReprints()` (`reprintIndex.js`, via DatabaseService) says no other printing shares the illustration (32% of pack rows): the number would have no printing left to choose. Unknown answers `true`, so the read still runs before the pack and index load. Simulator (2,080 upright + 640 upside-down scans, against the previous ladder): exact 81.7% → 82.4%, no wrong card added, crop rounds per scan 6.3 → 5.1 upright and 17.1 → 7.1 upside down, collector reads −16%. APK 904's log (11 scans, all correct) added three rules: a padded number's leading zero read as the letter O ("R O044", 3 of 4 unparsed ML Kit strips) is turned back into 0 in `parseCollector`, the only substitution allowed because a leading zero cannot change the number; a frame whose own collector reading names the artwork's best card with visual ≥ 0.90 is decisive despite a different-name gap under 8 (`isCollectorConfirmed`, accepted by `shouldAcceptMatch` as *collector-confirmed frame*; Prairie Stream had spent 3 frames and 29 crops at 40/7); and a reading that names another card with visual < 0.5 against a clear art match (≤ 75, gap ≥ 25) is logged `ignored` instead of causing a name conflict (Currency Converter frc/55 read as frc/56 at visual 0.000). Simulator against db3c1fb: multi-frame scans 430 → 366 of 2,080, right card 95.2% → 95.4%, no wrong card added, upside-down unchanged. A q85 crop JPEG (from q95) was tried in the same run and dropped: it moved upside-down results both ways and added a wrong card.
- **Newest same-art printing.** Dual modes swap an artwork-only hit for the newest released printing of the same illustration through `reprintIndex.js` (the `reprints-*.bin` file in the manifest). Its rows are global pack rows, so it is used only after the whole pack loaded in manifest order, and the row's card id is checked first. A confirmed reading or a set lock wins over it.
- **CameraX** (`DeckloomCameraPlugin.java`, `CardAnalyzer.java`, `CardEdges.java`, `cameraX.js`) owns the rear camera while selected: the analyzer finds the card on a luminance frame scaled to 256 px on its short side and keeps the last four 640×896 rectified crops, which JS fetches by frame id as JPEG. Since APK 900 each slot also holds the 480×192 collector strip rectified straight from the full analysis frame, so its small text is resampled once and never goes through JPEG; `card` returns it as base64 gray beside the crop, Dual AI prefers it (`native-strip` in the OCR log) and falls back to the crop's strip on older APKs (`crop-strip`). Since APK 906, `card` with `read: true` also starts ML Kit on that strip in Android at once (`CollectorText.normalize` is a byte-for-byte port of `normalizeStrip`; the reply carries `reading: true`), and `collector({ id })` returns the text with `ms`, ML Kit's time from the cut. The read then overlaps the crop's bridge trip, decode, warp and first match instead of starting after them; the OCR log shows `native-early … @<wait>ms ml=<ms>`. Only one early read runs at a time and only the latest frame's is kept: a busy reader, a failed or stale read, or an older APK falls back to sending the strip (`native-strip`). An older web bundle never sends `read`, so the APK behaves exactly as 904 for it. The probe log shows each frame's `copy` and `warp` cost and each `card` call's `encode` time; warping only on request was deferred until those numbers come from a phone. Native changes need a new APK; the web side reaches an existing APK with the next deploy.
- **CameraX's edge finder is trained, not hand-tuned** (2026-12-27). Every scan-line vote in `CardEdges.java` is `rim()`, a 16-unit network (`EdgeModel.java`, generated by `scripts/train-camerax-edges.py`) over 9 luminance samples across the border. It replaced rules that only counted a dark rim on a lighter table, which missed white borders, full-art edges, heavy glare at the top and anything tilted past ~25°. The shape limits were loosened for tilt up to 45°. `CardAnalyzer` averages a 2×2 grid of source pixels per luminance pixel, and the model was trained on exactly that sampling: **change one and retrain**. The pipeline is `scripts/camerax-edges/` (simulated photos with known corners: 177 training cards, 160 held-out test cards, Scryfall images; commands in the trainer's header) and `EvalEdges.java` scores a detector build on the test photos. Measured on the simulator (corners within ~15 px, 2,400 photos): 44% → 76%; full scanner on 2,080 scans: exact printing 46% → 76% with no wrong card, against Dual AI 73% and Original 56%. Still weak: a black border on a dark playmat or on another card's black border (dark mat 39%, uneven stacks 46%), because the edge is barely there to see. The detector costs ~2.7 ms a frame against 0.7 ms before (container CPU); the phone's number is the probe log's `det`. **The CI APK must not be debuggable** (`buildTypes.debug { debuggable false }` in `android/app/build.gradle`): APK 902 logged `det=95–146 ms` and 6–11 fps on the S24 because debuggable code runs on ART nearly interpreted (the same detector under `java -Xint` takes 83 ms). Each `card` call also logs `call=` (the bridge round trip, encode included) and `decode=` (base64 to pixels in the WebView) beside `kb=`, the base64 it carried; on 902 the whole handover was 120–220 ms against 7–19 ms of encode. On 904 (non-debuggable) `det` fell to 14–38 ms at 14–17 fps, `call` was 22–84 ms and `decode` 30–66 ms for ~350 KB; the decode canvas is now one reused `willReadFrequently` canvas, because a default 2D canvas in the Android WebView is GPU-backed and every `getImageData` is a readback. The simulator matches against fingerprints made from the same Scryfall images it renders, so its match rates are optimistic for every engine alike.
- **CameraX's JS fallback** (`cameraXFallback.js`, same APK). When `CardEdges` finds no card, JS calls the plugin's `hold`: the analyzer keeps the next card-less frame at full resolution (`held`) and returns a 360-px upright JPEG of it. Dual AI's JS finder (`visionClient.inspect`, mode `dual`) looks at that copy, and `card` with `corners` cuts the 640×896 crop and the native strip from the held frame at those corners. The probe loop starts after `JS_FALLBACK_AFTER` native misses, retries every miss while the JS finder holds the card, and backs off on an empty table; corners are scaled into the native preview's coordinates so tracking and stability compare like with like. The `[probe]` line counts `js-fallback hits/tries`, a scan's method shows `js-fallback …`. An APK without `hold` answers UNIMPLEMENTED once and is never asked again. Simulator: all setups 76% → 82% exact, dark mat 39% → 71%; Original's `detectCardCorners` as the fallback scored 81%.
- **CameraX follow-up.** The edge model scores only samples reachable by the line search, including its maximum tilt. After a successful fit, `refineStack` can recover the top card from the inner printed frame when black borders merge on both axes. It leaves unsupported fits alone. Two JS fallback detections must use the latest held frame because Android has a single hold slot. Keep the idle retry timer on the native miss counter, which advances even when JS skips a frame.
- **Deferred collector pixels.** A client sending `deferStrip: true` can receive `stripDeferred: true` when native OCR started. It can fetch the same frame’s grayscale pixels with `strip({ id })` for retries. The OCR log shows `native-deferred` and adds `fetch=` only on retrieval. This saves 120 KiB of base64 per crop when no retry needs the pixels. Local OCR and older clients still receive the strip inline. Project a strip from the JPEG only when neither a usable native strip nor a deferred read is available.
- **APK identity.** `versionCode` is the Actions run number; the scan log header shows `[android] … build=N` beside the web bundle's SHA. CI APKs are signed with the shared debug keystore in the `ANDROID_DEBUG_KEYSTORE` secret (base64; store/key password `android`, alias `androiddebugkey`; `signingConfigs.debug` reads it through `ANDROID_DEBUG_KEYSTORE_PATH`), so a new APK installs over the old one. Without the secret the workflow warns and each runner signs with a fresh key, and every update needs an uninstall that clears local app data. The workflow prints the APK's certificate SHA-256 so two builds can be compared.
- **Weekly fingerprints.** `deploy.yml` also runs Tuesdays 05:17 UTC: `generate-card-hashes.js --weekly` adds new faces, `check-scanner-pack.mjs` fails the run if any existing row changed or went missing, and the job commits `public/scanner/hashpack/` to main from Actions before building. That push triggers the Supabase integration like any other push to main. The health check does not track this schedule, because `deploy.yml` also succeeds on every ordinary push.

#### OCR — removed from Original 2026-08-08

Collector-line OCR (printing auto-correct) and the title-OCR rescue are **gone from the Original engine**, along with the old `collectorOcr.js`, `nameMatch.js`, `DatabaseService.identifyByTitle`, the `scanOcr` setting, the `tesseract.js` dependency and ~6.7 MB of self-hosted assets in `public/ocr/`. Dual AI (above) is a separate reader with stricter rules, now the default engine; today's `collectorOcr.js` is its tesseract fallback, not the old module.

Both were measured against real device logs and neither earned its place. The title rescue fired on seven logged scans and **every one still missed** — it never once converted a miss into a hit, at 97–516 ms a time. The collector-line refinement had been reported as *"has not worked well at all"* in practice since July. Meanwhile the scan path itself was tuned to 41–216 ms typical with zero wrong matches, so the fallbacks were paying a latency cost to rescue failures that had largely stopped happening.

**Same-art reprints are not a hole — printing selection is deliberate and unchanged.** The art hash carries no set information, so every printing of one artwork ties on distance, and the tie is resolved in two defined ways: the **Lock Set** setting restricts the candidate pool up front (`buildAllowedFlags` in `matchCore`), and with no lock the **newest printing** wins — the manifest lists chunks newest-first and `rank()` inserts equal-distance candidates *after* existing ones (`top[at - 1].d > d`, strictly greater), so the first row in scan order takes it. Collector OCR only ever narrowed that same choice; it did not provide a capability that is now missing.

The one genuine loss in Original is that there is **no name-based fallback when hashing fails** — a scan that cannot hash simply misses. `visionClient.getCollectorStrip()`/`getTitleStrip()`, the vision worker's `getStrip` handler, and `ScannerEngine`'s strip extraction were removed with the rest.

#### Hash algorithm — must match seed script exactly

`computePHash256` pipeline v6 (client + `generate-card-hashes.js` must be identical):
1. `resize` art crop (424×248) to 32×32 — client uses `areaResizeRGBA` (exact INTER_AREA-equivalent pixel-area averaging), seed uses Sharp `mitchell`; no pre-blur (area-averaging low-passes inherently)
2. BT.709 grayscale (`rgbToGray32x32`) — weights: 0.2126 R, 0.7152 G, 0.0722 B
3. `percentileCap(0.98)` — glare suppression
4. `CLAHE(tileGrid=4×4, clipLimit=40)`
5. 2D-DCT via `dct2d()` with **precomputed cosine/norm tables** (built at module load in `hashCore.js` — do not add `Math.cos` calls back to the inner loop)
6. Top-left 16×16 DCT coefficients → median threshold → 256-bit hash

**If any step changes, run `generate-card-hashes.js --reseed`, bump `HASH_PIPELINE_VERSION` (seed script) and add the new version to `SUPPORTED_HASH_VERSIONS` (packLoader.js).** `computeAllHashes`'s `foilHash` uses `percentileCap(0.92)` instead of 0.98 — client-side only, never changes stored hashes.

**Pipeline v7 second signal** (format-v2 packs): `phash_full_hex` — whole-card luma pHash (`computeFullCardHash` client-side, once per warped orientation). `matchCore` combines: art 0.45 + color 0.20 + full 0.35×`FULL_SCALE`(1.14, harness-calibrated so random ≈ art's 126); without a full hash it collapses to the exact v6 formula (0.65/0.35), so v1 packs behave identically. A second LSH band index over full hashes rescues candidates whose art hash was destroyed by glare. v2 packs also carry **DFC back-face rows** (same scryfall id, face=1) and **flavor names** (Marvel/Godzilla crossover cards print the flavor name; carried in the pack, no longer read by anything since OCR was removed).

**Multi-frame fusion** (`hashFusion.js`, shipped): when no sampled frame passes the acceptance gates, CardScanner per-bit majority-votes the frames' primary hash sets (art/color/full/tiles) and tries one fused match labeled `fused` — glare flips different bits in different frames, so the majority hash is cleaner than any single capture. Rescue-only: it runs after the normal path failed and goes through `shouldAcceptMatch` like any other frame, so `MATCH_ACCEPT_CEILING` binds it too. It inlined its own gate until 2026-08-08 and could accept up to `MATCH_THRESHOLD` (122) — straight through the band where every logged match has been wrong.

**Tile hashes (v8 experiment — built, measured, NOT shipped):** `tileHash.js` (G×G per-tile art hashes), pack format v3 (`phash_tiles_hex` section), and the `matchCore` tile blend (best G²−⌊G²/4⌋ tile distances at art 0.15 + tiles 0.30 + color 0.20 + full 0.35×`FULL_SCALE`) all exist, are unit-tested, and are fully wired through the client — but `TILE_GRID = 0` keeps them dormant. `scripts/scanner-grid-harness.js` (400 probes over a 1050-card lookalike-heavy pool, simulated capture degradation) showed every grid **reduces** the same-name wrong-art margin (p10: baseline 60.2 → 2×2 59.5 → 3×3 55.1 → 4×4 51.7): under corner-detection error/blur the correct card's tile distances inflate faster than its whole-art distance. Do not enable tiles without re-running the harness and beating the baseline margin. The shipped pack stays pipeline v7 / format v2.

**Per-channel RGB hashes (measured 2026-08-08, NOT shipped):** external MTG sorters commonly hash R/G/B separately where we hash saturation (`phash_hex2`). `scripts/scanner-color-harness.js` (220 probes, 1050-card pool, 10 scenarios, 6 weighting configs) measured it: pooled lookalike margin p10 **57.06 → 58.04** at best, of which +0.35 is recalibration alone (`FULL_SCALE` re-measures to 1.168 on the larger pool, and `base-cal` beats `base` in all ten scenarios). Three extra 256-bit hashes per row is **+11.5 MB on a ~15 MB pack** plus a format bump and a full `--reseed` — nowhere near justified for ~1.7%, and the winning config was unstable across runs.

The one real effect: RGB is markedly more **white-balance robust** (margin p10 51.71 → 56.23 on colour-cast scenarios, ~+9%), because `computeHashFromGray` runs `percentileCap` → CLAHE *per plane* and largely normalises a per-channel gain away, whereas saturation is computed as `(max−min)/max` from raw RGB before any normalisation. On every non-cast degradation RGB is equal or slightly worse. Revisit only if colour cast becomes a real-world complaint.

**Adaptive z-score acceptance (measured 2026-08-08, NOT adopted):** tmikonen's `magic_card_detector` accepts when `(mean_of_others − min_distance) / std > 4.0` instead of on absolute thresholds. `scripts/scanner-gate-harness.js` probes cards held **out** of the reference pool alongside in-pool ones, because a looser gate always wins when every probe has a correct answer. Result: `z-all@5` matches `fixed-prod` on true-accept (99.8%) with ~19× fewer false accepts (1.15% → 0.06%) — but it needs mean/std over *every* row, which is exactly what the LSH band index exists to avoid. The affordable version (`z-top50`, stats over a truncated near-neighbour set) collapses to **84.7%** true-accept. That kills it.

Two findings from that run outlive the verdict:
- **`MATCH_THRESHOLD = 122` looks loose.** Correct matches sit at bestDist p95 62.3; held-out cards bottom out at 92.0 (p05 99.3). There is an empty corridor 62→92 and the threshold sits above it. **Do not retune on this evidence alone** — see the fidelity limit below.
- **The harnesses' probes are easier than reality.** Reference hash and degraded probe derive from the *same* Scryfall render, so there is no reproduction gap (no printing variation, camera colour science, paper texture, or real foil — Scryfall renders are non-foil and glare is simulated as additive radial blobs, not directional holo sweep). Motion blur, JPEG artifacts, illumination gradients, and warp edge-bleed are absent entirely. That is why the gate harness rejected 0 of 2596 correct matches — it could not reproduce the failure regime the rescue stack exists for, so absence of failure there is not evidence of absence in production. `scripts/scanner-degradation-preview.js` dumps the scenarios as PNGs for exactly this judgement. Settling either question needs real capture distances logged from the app.

#### Diagnosing slow or failing scans

Every scan attempt emits one `[scan]` line with a per-stage wall-clock breakdown — always on, not `DEBUG`-gated:

```
[scan] 940ms hit "Card" | frames 1:118/12 2:96/40 | cap 250 det 90 warp 40 hash 210 match 300 | ladder 5 | src corners | mode manual
```

`src` names the winning path (`corners` / `reticle` / `+rot180` / `fused×N`), and `mode` separates auto-scan from manual — they differ materially, because auto-scan hands frame 1 a prefetched frame (skipping a capture and a detect pass) and never runs the reticle fallback.

Reading these off a phone used to need USB debugging and `chrome://inspect`. The same lines now also go to `src/scanner/scanLog.js`, a 100-entry in-memory ring buffer rendered at the bottom of **Scanner Settings for `admin_users` only**, with copy and clear. Memory only — never persisted or transmitted.

The auto-scan probe loop also reports itself every 2.5 s, but **only when a scan has not already drained the counters** — the "tracking frame flashes but nothing scans" state produces no `[scan]` line at all, so it was previously invisible:

```
[probe] ×5 over 2833ms (567ms/probe) | quad 0/5 (full 4) stable-max 0/1 | drift 0px (limit 10) darea 0% (limit 20) | cap 3037 det 935
```

`quad N/M` separates the failure modes: a low ratio **with a card in frame** means detection is intermittent; a high ratio with `drift` over the limit means the quad is moving between probes. Long runs of `quad 0/N` usually just mean an empty table — don't read them as a detection failure.

**Measured per-stage costs on a real device (Samsung S24, Android 16), 2026-08-08:**

| stage | cost | note |
|---|---|---|
| `CameraPreview.captureSample()` | **~400–500 ms** | the floor; a bridge round-trip of base64 JPEG. Lowering `quality` does *not* help — it is transfer, not encode |
| detection, quick (pass 1) | ~50–60 ms | |
| detection, full (4-pass) | ~120–180 ms | 5–10× cheaper than the frame it is given |
| match, LSH-indexed | ~15–30 ms | near-independent of pack size |
| match, broad re-rank | ~90 ms+ per call | full 111k linear scan |

**Start here for any "scans got slow" report**, and note the tuning below was all derived from these logs — the constants are evidence, not preference:

- `MATCH_ACCEPT_CEILING = 93` — no acceptance path may exceed it. Real matches measured 47–90, wrong ones 97–105. The bands **do overlap** (one correct read landed at 99), so this is a deliberate trade: a wrong card written into a collection is worse than a re-scan.
  - **No gate that decides whether to KEEP LOOKING may sit above it either.** `shouldExpand()` and `isDecisiveCandidate()` compared against `MATCH_THRESHOLD` (122) and `MATCH_STRONG_SINGLE` (108) until 2026-08-08, so a candidate at 99 with a clean gap counted as decisive: the ladder returned early, the 180° and reticle passes were skipped, the stability loop broke after one frame — and then the ceiling rejected it. The scan was refusing to look further at a guaranteed miss, which is what a device log of six consecutive `1:9x/8+` single-frame misses on one stationary card looks like. `ladder N` in the `[scan]` line counts the crop variants actually taken to the matcher, so the cost of expanding is measurable. `shouldTryMarginalVariants()` (the 6 expensive crops) deliberately stays on the old threshold.
- `BROAD_BUDGET_PER_SCAN = 1` — the broad re-rank has never produced a correct winning match in any logged session; it either contributed nothing or produced a false accept.
- `AUTOSCAN_PROBE_STABLE = 1` — two consecutive detections were the binding constraint, not a safety net: `drift` measured 0–5 px against a 10 px limit, so quads were never *moving*, just not *found* every probe.
- Probe capture quality must stay at `NATIVE_CAPTURE_QUALITY`. Dropping it to 50 made detection intermittent and the loop stopped reaching scans at all.

Result: worst-case scan went 5863 ms → ~1600 ms, typical 41–216 ms, and wrong matches went 4-in-8 → 0-in-17 across two sessions.

#### Hash database delivery — static hash pack

The hash pack (`public/scanner/hashpack/pack-v*-*.bin` + `manifest.json`, newest sets in chunk 0) deploys with the web app and is fetched over the network on native too — `capacitor.config.json` sets `server.url` to `https://deckloom.app`, so the WebView runs on the live origin and never reads bundled assets. The native builds strip `dist/scanner` before `cap sync` so the ~15 MB pack isn't dead weight in the APK. **Native has no offline first run**: it needs network once, after which the service worker (app shell) and the IDB chunk cache (pack) cover offline use. The client (`packLoader.js` → `DatabaseService.js`) caches chunks as single ArrayBuffer blobs in the IDB `scanner_pack` store and posts them to `hashMatchWorker.js`, which owns the band indexes. Scanning unlocks after the first chunk; the rest streams in the background. The client accepts hash versions 6, 7, and 8 (`SUPPORTED_HASH_VERSIONS`) — newer-pipeline features degrade gracefully on an older pack.

- **Seeding workflow:** `node scripts/generate-card-hashes.js` → commit `public/scanner/hashpack/`. The pack is the script's own incremental state (Supabase is not involved); new cards produce delta chunks, checkpointed every 8k rows (an interrupted run resumes), and fragmented packs auto-consolidate. `--reseed` rebuilds everything (hash algorithm changes).
- Chunk filenames are content-hashed; `manifest.json` is the only mutable file.
- The service worker must never precache `scanner/**` (see `globIgnores` in `vite.config.js`).
- **Rows the matcher never returns** (2026-12-29): `SCAN_EXCLUDED_NAMES` (World Championship "Blank Card" inserts, 10 rows) and `SCAN_EXCLUDED_SETS` (`unk`, the 559 Unknown Event playtest cards) in `matchCore.js`, in every engine. They stay in the pack, so removing an entry undoes it with no reseed. Heavy glare washes an artwork white and these sit closest to a white or placeholder artwork: in the simulator they were 7 of 11 wrong cards over 2,720 scans and 9 of 13 over the 530-scan unusual-card set (Future Sight, battles, art cards, sagas…; probes in `/mnt/project-files/scanner/simulation/bench/run9/`). Owners add one by search.
- **An art card that wins is ranked beside its real card.** An art-series row (set `a` + a set code the pack also holds: `atle`, `amid`, `amsh`…, ~5,350 rows) shares its illustration with the real card, and the band shortlist could hold the art card without the real one: in all 3 simulator scans that returned an art card for a real card, the real card scored closer (68 vs 79, 73 vs 90, 81 vs 84) but was never ranked. When an art card wins an indexed rank, `matchCore` adds every row whose face name equals the art card's first name and ranks again (a face-name index, built the first time it is needed, ~170 ms once). Main set: wrong 3 → 1, upside-down 6 → 5; the 8 real art cards in the unusual-card set are still found. A scan that already ranked everything (broad re-rank, small store) is left alone. Original still returns `amid` Arlinn for Arlinn's back face, which is a genuine closer score, not a shortlist miss. Heavy glare landing on other pale artworks (Endless Sands, Whiteout) is left as is: Jan (2026-12-29) accepts misses under heavy glare, and no whole-card rule separated those scans from correct ones.
- The old Supabase `card_hashes` table is retired; the drop migration (`20260703122930_drop_card_hashes.sql`) is applied and reclaimed ~75 MB. The static pack is now the sole hash source.

### Life Tracker (`LifeTracker.jsx`)

#### Multiplayer Lobby

Host creates a session → others visit `/join/:code` on their own device → host starts game.

- `game_sessions` table: `id, code, status ('waiting'|'playing'), config, host_user_id`
- `game_players` table: `id, session_id, slot_index, user_id, display_name, color, deck_name`
- 6-char join code uses `CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'` (no ambiguous chars)
- Join URL built with `import.meta.env.BASE_URL` for correct dev/prod paths
- Realtime via Supabase `postgres_changes` subscriptions on both tables
- `JoinGame.jsx` is a **public route** (outside `PrivateApp`) at `/join/:code`

#### Unified Game Log

`gameLog: [{ts, type, playerName, playerColor, delta, total, key?, fromName?}]` — flat array (newest first, max 120 entries). Each event carries `playerName`/`playerColor` at the call site (not inside the callback) so there's no stale-closure issue.

**Removed:** `PlayerHistoryOverlay`, per-player 📜 button in `nameRow`, `playerHistory`/`historyPlayerId` state, `addHistoryEvent`. If you see any of these names they are stale.

---

## Supabase Table Notes

- `cards` — user's owned cards, RLS by `user_id`
- `folders` — type is `'binder' | 'deck' | 'list' | 'builder_deck'`; description JSON may include `isGroup: true` for group folders. Deck folders also carry cached rollups `deck_color_identity` + `deck_card_count`, maintained by statement-level triggers on `deck_cards`/`deck_allocations` (`refresh_deck_rollups`) — the Builder index RPCs (`get_my_decks`, `get_community_decks`) read these instead of re-joining `card_prints` per card (which blew statement timeouts under autovacuum I/O). Never write these columns from the client; if you add another write path to deck contents, the triggers cover it automatically
- `folder_cards` — links `folder_id` + `card_id` + `qty` for binders/lists
- `deck_allocations` — links `deck_id` + `card_id` + `qty` for owned cards assigned into collection decks
- `deck_allocations_view` — view joining `deck_allocations` with card data
- `list_items` — wishlist items: `folder_id, name, set_code, collector_number, scryfall_id, foil, qty`
- `deck_cards` — builder deck cards (separate from collection ownership)
- `deck_cards_view` — view joining `deck_cards` with card/print data; queried by `fetchDeckCards()`
- `card_prints` — normalized print metadata shared across ownership, deck builder, prices, scanner, and name-based search (~119k English paper prints, near-complete Scryfall coverage). The daily price-sync workflow inserts newly-released prints from the same bulk stream and backfills search metadata (`released_at`, `edhrec_rank`, `illustration_id`, `finishes`), capped by `PRINT_BACKFILL_LIMIT`/run to avoid dead-tuple bloat. Trigram GIN index on `name`
- `oracle_cards` — one row per `oracle_id` with legalities, representative image/printing metadata, and double-faced `face_names`; read-only to clients and refreshed from Scryfall bulk data. `get_recommendation_card_metadata(text[])` prefers `card_prints`, then falls back to this table and resolves EDHREC front-face aliases
- `user_settings` — single row per user; includes `nickname`, `anonymize_email`, `reduce_motion`, `higher_contrast`, `card_name_size`, `default_grouping`, `keep_screen_awake`, `show_sync_errors`, `premium`, `profile_config`
- `card_prices` — shared daily market prices keyed by `scryfall_id + snapshot_date`; app keeps only today and yesterday. Columns: Cardmarket/TCGplayer regular+foil (Scryfall), Card Kingdom retail+buylist and Cardsphere regular+foil (MTGJSON; Cardsphere empty so far), `price_tix`; mapped to `prices` keys in `src/lib/priceColumns.js`. The daily rewrite bloats its btrees (back to ~2x packed size within three weeks of a manual reindex), so the `weekly-card-prices-reindex` pg_cron job runs `reindex table concurrently public.card_prices` Sundays 05:20 UTC — the first run took 41 MB of indexes to 21 MB in 6 s
- `collection_value_snapshots` — per-user daily collection value: `user_id, snapshot_date, total_eur, total_usd, card_count`; RLS owner-only. Written two ways: a pg_cron job (`daily-collection-value-snapshots`, 04:30 UTC, after the 03:20 price sync) runs `record_daily_value_snapshots()` with `ON CONFLICT DO NOTHING`, and Stats upserts on visit with manual price overrides applied (client value wins). The cron function is SECURITY DEFINER with EXECUTE revoked from anon/authenticated
- `game_sessions` — multiplayer life tracker sessions; `status`: `'waiting' | 'playing'`
- `game_players` — player slots per session; `user_id` is null until a player claims the slot
- `game_results` — deck win/loss history: `session_id, user_id, deck_id, deck_name, format, player_count, placement`
- `tracked_games` — historical game tracking records
- `deck_bracket_state` — one row per Commander deck folder (since 2026-12-14): `rules_version`, `estimate` (analyzer), `declared` (owner; null = Auto), `legacy_bracket` + `legacy_reviewed_at` (a manual choice made under the pre-December rules, snapshotted once by the migration — 9 decks — and shown for review, never applied). Written only through `set_deck_bracket_state(deck, op, value, rules)` (`estimate` / `declare` / `auto` / `clear`), which writes both halves of a linked pair from one authority row (the caller's deck, else the counterpart's) and mirrors `declared ?? estimate` into each description as `bracket` + `bracketManual` + `bracketRules`, so list views and public RPCs keep reading the description. When neither half has a row yet (a duplicated or restored deck, or a pick written by an older bundle), the RPC seeds it from a manual pick in the description: stamped with the current rules → `declared`, otherwise → `legacy_bracket`. **A description with `bracketManual` but no current `bracketRules` is legacy, not a declaration.** **Any unstamped `bracket` is equally not a December number** (old B4 meant Optimized): tiles, headers, profiles and the My Decks filter/sort go through `deckBracketSummary(meta)` / `components/DeckBracketPill.jsx`, which show nothing until the owner's deck index re-estimates the deck; `get_community_decks` matches `p_bracket` only against `p_bracket_rules` when the caller passes it, and `get_public_decks` returns `bracket_rules` + `bracket_manual`. DeckView shows the bracket read-only, owner included (only the builder has the inputs an estimate needs: Oracle text, the combo check, the builder half of a pair); the owner sees the legacy note there and chooses in the builder. RLS owner-only, no anon access. ~100 bytes per deck, rewritten only when a value changes
- `deck_tune_undo` — one row per builder deck whose owner applied a Tune in place (since 2026-12-15): `op_id` (a retried apply with the same id is answered, not repeated), `after_digest` (md5 of the deck's rows right after the apply), `summary`, `journal` (the full rows the apply removed, plus ids and old quantities of the rest; CHECK ≤ 64 KB, ~2–10 KB typical). No client policies or grants: only `apply_deck_tune`, `undo_deck_tune` and `deck_tune_undo_status` (SECURITY DEFINER, owner-checked) touch it. Replaced by the next apply, deleted by undo, cascades with the deck. Refusals raise P0001 `deck_changed` / P0002 `nothing_to_undo` with the readable text in `hint` (not 40001, which reads as retryable)
- `deck_changes` — deck-level action history (printing optimize, visibility, bracket, import, commander); one row per action, capped at 100/deck via the `prune_deck_changes` trigger, RLS owner-only. Logged via `src/lib/deckHistory.js` (`logDeckChange`, `fetchDeckHistory`); shown in the DeckBuilder "Deck History" modal. NOT per-card diffs
- `feedback` — user bug reports & feature requests: `type ('bug'|'feature'), description, contact, user_id`
- `feedback_attachments` — optional screenshots linked to `feedback`; files live in the `assets` storage bucket
- `deck_view_stats` — running view total per public deck: `deck_id, total_views, last_viewed_at`; RLS owner-read, written only by `record_deck_view`
- `deck_view_daily` — one row per deck per day: `deck_id, view_date, views`; pruned beyond 180 days by `prune_deck_view_daily()`, run weekly by the `weekly-deck-view-daily-prune` pg_cron job (Sun 04:50 UTC, after the other maintenance jobs). Pruning costs no reporting — `deck_view_stats.total_views` is the all-time figure and is untouched. No per-view event rows exist by design
- `card_hashes` — **dropped 2026-07-04** (pipeline v7 reclaimed ~75 MB): clients consume the static hash pack, and the seed script uses the pack as its own state. The pack in `public/scanner/hashpack/` (+ git history) is the only copy of the computed hashes; a full re-hash via `generate-card-hashes.js --reseed` rebuilds it from Scryfall in a few hours
- `admin_users` — users with admin access: `user_id, active`; checked by `isCurrentUserAdmin()`
- `app_config` — key-value config store used by admin/home: keys include `changelog`, `feedback_resolved`
- `shared_folders` — shared deck/folder links for public share URLs
- `account_deletion_requests` — user account deletion requests
- `account_deletion_request_events` — audit trail for deletion request status changes
- `tournament_sessions` — tournament instances created in `Tournaments.jsx`
- `tournament_players` — player slots within a tournament session

---

## External APIs

| Service | Usage | Notes |
|---|---|---|
| Scryfall | Card data, search, autocomplete, catalog | Rate-limited: 75 cards/batch, 120 ms delay. Name-based search surfaces (AddCardModal, scanner manual add, Trading, Home autocomplete) are served from our own `oracle_cards`/`card_prints` tables via `src/lib/cardSearch.js` with Scryfall as fallback only; syntax search, rulings, catalogs, sets, and images stay on Scryfall |
| Supabase | Auth, cloud sync | RLS enforced; never bypass with service key |
| MTGJSON | Card Kingdom prices (`AllPricesToday`; its Cardsphere block was empty in Dec 2026), daily price movers (`AllPrices`) | MIT. Bulk files only, downloaded by Actions; blocked from the cloud dev container |
| frankfurter.app | EUR↔USD rates | Cached 6 h in IDB |
| EDHRec | Commander recommendations | Direct fetch — `json.edhrec.com/pages/` sends CORS `*` |
| deckloom-og worker | MTG RSS feeds | `deckloom.app/api/rss?feed=<url>` — allow-listed feeds only, edge-cached 15 min, CORS `*`. Adding a feed requires updating `RSS_ALLOWED_FEEDS` in `cloudflare/og-worker/worker.js` + redeploying |

### Card-art search (`search_card_art` RPC)

Every card-art picker in the app runs on `card_prints`, **not** Scryfall's `unique=art` search: binder tiles + collection-deck tiles (`Folders.jsx`), wishlist tiles (`Lists.jsx`), the profile header (`Profile.jsx`) — all via the shared `components/CardArtPicker.jsx` modal — plus life-tracker seat backgrounds (`components/lifeTracker/ArtPicker.jsx`, used by the seat sheet and the public `/join/:code` page). Two reasons the old direct-to-Scryfall version was wrong:

- **Double-faced cards were invisible.** Scryfall puts `image_uris` on each entry in `card_faces` for DFCs, never at the top level, and every picker filtered on `card.image_uris?.art_crop` — so transform/MDFC cards silently vanished from results.
- **A typo logged a console error per keystroke.** `cards/search` answers **404** when nothing matches; the browser logs that as a failed request regardless of how the app handles it.

`search_card_art(search_term, max_results)` returns one row per distinct artwork (`illustration_id`), and a genuine two-sided print contributes a second row for its back-face art — derived by swapping `/normal/` → `/art_crop/` in `card_faces[1].image_uris.normal`. Split cards ("Fire // Ice") also have two faces but no per-face image, which is what gates that extra row. **Terms shorter than 3 characters return nothing**: the trigram index on `card_prints.name` can't produce candidates below that and `ilike` degrades to a 3.4 s seq scan over ~113k rows. `MIN_ART_SEARCH_LENGTH` in `cardSearch.js` mirrors the limit client-side.

**Plain card-name searches have the same 3-character floor** (since 2026-12-12): `search_card_names` and `search_deck_builder_cards` return nothing below it, and every name search box gates on `MIN_NAME_SEARCH_LENGTH` / `meetsCardSearchMinimum()` from `cardSearch.js`. At 2 characters they scanned all of `oracle_cards` and were half of the logged statement timeouts. Scryfall-syntax queries go to Scryfall and keep a 2-character rule.

`EXECUTE` is granted to **`anon`** as well as `authenticated` — `/join/:code` is a public route and its seat picker must work for a signed-out guest.

Builder decks have no art picker: their tile art is derived from the commander via `useDeckArts`/`coverArtUri` (`src/lib/deckArt.js`), not a name search.

### RSS Feed Parsing

MTGGoldfish uses **Atom** format (`<feed>/<entry>`, link via `getAttribute('href')`). EDHREC and MTGArenaZone use **RSS 2.0** (`<rss>/<item>`, link via `textContent`). Always detect with `doc.querySelector('feed')` before parsing.
