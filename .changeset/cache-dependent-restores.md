---
"@beachside/cli": patch
---

A setup cache is now refused before anything is created on a provider whose snapshot restores depend on the snapshot, such as Archil, instead of building a cache that no later create could restore.
