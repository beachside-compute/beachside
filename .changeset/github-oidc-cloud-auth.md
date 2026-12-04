---
"beachside": minor
"@beachside/cli": minor
---

Support GitHub Actions OIDC authentication with Beachside Cloud without storing `BEACHSIDE_TOKEN`. Trusted workflows with `permissions: { id-token: write }` automatically exchange their GitHub OIDC token for a short-lived `bsw_` workflow token (auto-refreshed before expiry) for SDK Cloud sync, CLI org-wide Cloud state, and hosted credential broker grants, while untrusted workflows in implicit auto-detect mode fall back cleanly to local-only mode.
