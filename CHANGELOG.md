# Changelog

## 0.1.2 - 2026-12-08

- Fix: the scan API returned `is_owner` as `{}` for everyone. `isOwner` is async and the route never awaited it, so the Promise serialized to an empty object (truthy in JS). The field is now a real boolean. Owner-only mutations were never affected, they await the check.

## 0.1.1 - 2026-12-07

- Fix: robots.txt parser now honors User-agent groups, so a Disallow aimed at another bot no longer blocks this crawler. Rules for `*` or `LinkRotKiller` still apply.
- Add: CI workflow (`.github/workflows/ci.yml`) runs `npm ci`, `npm test`, and `npm run build` on push to main and on pull requests. The repo had no workflow, so tests never ran in CI.
