# Changelog

## 0.1.1 - 2026-12-07

- Fix: robots.txt parser now honors User-agent groups, so a Disallow aimed at another bot no longer blocks this crawler. Rules for `*` or `LinkRotKiller` still apply.
- Add: CI workflow (`.github/workflows/ci.yml`) runs `npm ci`, `npm test`, and `npm run build` on push to main and on pull requests. The repo had no workflow, so tests never ran in CI.
