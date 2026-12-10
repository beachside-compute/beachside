---
"@beachside/cli": minor
---

`beachside token create <name> [--role developer|viewer] [--expires 30|90|365|never]`, `token ls` and `token revoke <id>` manage your Beachside Cloud org's API tokens (`BEACHSIDE_TOKEN` for the SDK and CI) with your `beachside login` session and current org, so you no longer need the dashboard to get one. The new token is shown once; `--json` puts it in `data.token`.
