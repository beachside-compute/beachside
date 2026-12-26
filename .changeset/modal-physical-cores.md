---
"@beachside/modal": patch
---

Reserve the CPU you ask for on Modal. Modal counts physical cores, each two vCPUs, but the adapter sent `resources.vcpus` as cores and so reserved, and billed, twice the request. `vcpus: 2` now reserves one core instead of two; double `vcpus` to keep the previous reservation. Sandboxes without `resources.vcpus` are unaffected.
