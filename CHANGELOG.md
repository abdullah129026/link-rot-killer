# Changelog

## 0.1.11 - 2026-12-25

- Fix the crawl caps and spacing the tick claimed to enforce but did not. Page discovery checked `counts.pages >= max_pages` but only updated the count after inserting, so one link-heavy homepage queued pages far past `max_pages` (up to the 3000-target ceiling, all of them crawled), and parallel host groups each read the same stale count. Discovery now reserves against both caps synchronously and refunds rows that already existed. Claimed targets the tick budget never reached stayed `in_progress` for the 10-minute lease, and once the lease expired `countOpen` stopped counting them, so a scan could finish with targets unchecked; they now go back to pending at the end of the tick. Target checks built a fresh fetcher per target, so the 750ms per-host politeness spacing never applied to outbound links or images, and the cross-tick throttle ledger was written every tick but never read. Checks now share the page fetcher's spacing map and seed it from the ledger. The YouTube oEmbed fetch also had no timeout, so a stalled response hung the whole tick. Five new tests; all fail on the old code.

## 0.1.10 - 2026-12-22

- Fix SSRF guard letting non-global addresses through: it refused only the classic private ranges, so a host whose DNS answers with a CGNAT address (100.64.0.0/10, where cloud metadata lives at 100.100.100.200), a hex-form ipv4-mapped ipv6 (::ffff:7f00:1 is 127.0.0.1, ::ffff:a9fe:a9fe is the 169.254.169.254 metadata address), or a NAT64, 6to4 or Teredo wrapper around a private ipv4 was fetched like any public site. Addresses are now parsed to numbers and checked against the IANA special-purpose ranges, wrappers judged by the ipv4 they embed (the same wrappers around a public ipv4 stay allowed). IPv6 literal URLs also work now: the brackets URL keeps on the hostname were passed to dns.lookup, so every ipv6 literal failed as a DNS error instead of being checked. Four new tests; all fail on the old code.

## 0.1.9 - 2026-12-18

- Fix silent truncation at the PostgREST 1000-row response cap. A scan can hold 3000 targets and as many findings, but every unbounded read in `lib/db.js` returned only the first 1000 rows: findings past 1000 vanished from the scan page, CSV, PDF and GitHub issue, the health score was computed over a subset, triage carryover lost ignored findings, bulk triage of a group over 1000 failed as unknown ids, a page linking to more than 1000 targets lost their source edges, and `countTargets` counting returned rows capped the total at 1000 so the 3000-target ceiling never engaged. Unbounded reads now page with `range()` under a stable order, `.in()` lists are chunked, and target counts use exact head counts. Six new tests run against a stub that enforces the cap; all fail on the old code.

## 0.1.8 - 2026-12-15

- Fix open redirect in the login target guard: it blocked `//evil.example` but not `/\evil.example`, and URL parsing treats backslash as `/` (and strips tab/CR/LF), so `/\evil.example`, `/\/evil.example` and tab/newline variants all resolved off-site. The auth callback redirects to this value even without a sign-in code, so it was an unauthenticated open redirect off the trusted domain. Targets containing backslash, tab, CR or LF now fall back to `/`. Assertions added to the existing guard test; they fail on the old code.

## 0.1.7 - 2026-12-14

- Fix sitemap URLs with query strings being crawled mangled: `parseSitemapBody` never decoded XML entities, so a loc written the only valid XML way, `?a=1&amp;b=2`, was fetched as `?a=1&amp%3Bb=2`, checking the wrong page and never deduping against the same page found in HTML links. CDATA-wrapped locs were dropped entirely. Locs now decode the five predefined XML entities in a single pass (so `&amp;lt;` stays `&lt;`) and accept CDATA. One new test covers both plus the double-decode guard; it fails on the old code.

## 0.1.6 - 2026-12-13

- Fix SSRF guard bypass in the robots.txt fetch: it checked only the initial host, then fetched with `redirect: 'follow'`, so a site could bounce the crawler's robots request to a private or link-local address with no per-hop check. Robots now goes through the same `fetchUrl` as pages (manual redirects, guard re-run per hop), so a private redirect is refused before the request is made and legitimate public redirects (apex to www) still yield their rules. Two new tests cover the private bounce and the public redirect.

## 0.1.5 - 2026-12-12

- Fix fetch timeout cancelled before the body was read: the abort timer was cleared as soon as response headers landed, so a page that sent headers then stalled its body hung the crawl tick past its budget (and the same page re-hung every reclaim until the lease expired). The timer now stays live until the body is consumed, in both the page fetch and the robots.txt fetch, and a stalled body reports `timeout`. One new test covers the slow-body case; the existing slow-response test only stalled before headers.

## 0.1.4 - 2026-12-10

- Fix: a failed scan lost its progress stats. `setScanFailed` replaced the whole `stats` object with just the error, so a scan that had crawled pages and found broken links showed 0 pages, 0 broken, and no notices. The error is now merged into the existing stats. Three new tests cover the merge, the empty-stats case, and error truncation.

## 0.1.3 - 2026-12-09

- Fix: re-scan bypassed the daily scan quota. `POST /api/scans` caps anonymous scans at 3 per IP per day and signed-in scans at 20 a day, but the re-scan route created a new scan with no quota check and stored `ip: null`, so re-scans never counted either. The quota check now lives in one shared helper (`checkScanQuota` in `lib/scan.js`) used by both routes, and anonymous re-scans record the client IP. Two new tests cover the shared helper at and under both caps.

## 0.1.2 - 2026-12-08

- Fix: the scan API returned `is_owner` as `{}` for everyone. `isOwner` is async and the route never awaited it, so the Promise serialized to an empty object (truthy in JS). The field is now a real boolean. Owner-only mutations were never affected, they await the check.

## 0.1.1 - 2026-12-07

- Fix: robots.txt parser now honors User-agent groups, so a Disallow aimed at another bot no longer blocks this crawler. Rules for `*` or `LinkRotKiller` still apply.
- Add: CI workflow (`.github/workflows/ci.yml`) runs `npm ci`, `npm test`, and `npm run build` on push to main and on pull requests. The repo had no workflow, so tests never ran in CI.
