---
"@beachside/cli": patch
---

`beachside cp` no longer leaves a `.part` file, or with `--no-clobber` a new local file, behind when a download fails right away.
