---
"@beachside/cli": patch
---

`beachside board` uses beachbar 0.8.0: `board guide claude-code|codex|pi` prints how each harness maps onto board commands, and `board reply --after <id>` refuses a reply when someone else wrote in the thread since that message (on a board server running beachbar 0.8.0 or later; older self-hosted servers ignore `--after`).
