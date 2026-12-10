---
"beachside": patch
---

Keep public constructor and function names when the published bundle splits shared code into a chunk. A renamed export such as `StateClientError` still reports its public name. `WaitAbortedError` instances still use the name `AbortError`.
