---
"beachside": patch
---

Keep public error constructor names stable in the published bundle. `OutcomeUnknownError` and the other SDK error classes keep their public names when the package is split into a shared chunk.
