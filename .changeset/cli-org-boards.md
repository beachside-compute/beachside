---
"@beachside/cli": minor
---

`beachside board` and `create --board` use your Beachside Cloud org's hosted boards when the CLI is signed in, with no local setup and nothing saved to disk. `create --board <name>` mints the sandbox's token through the cloud API and `rm`, `run` and `gc` revoke it there; `board ls`, `show`, `create`, `archive`, `rm`, `usage` and `token mint|ls|revoke` call the cloud API; `board tui <name>` and beachbar's agent commands (`task add`, `post`, `read`, ...) run as you with a 12-hour session token that is revoked when the command ends. Words with no hosted equivalent (`use`, `set`, `guard`, `login`, `mcp`, `token renew`) fail and say so. Signed out, `beachside board` still runs beachbar against your self-hosted boards, and `board tui <name>` is new there too, as `watch --board <name>`.
