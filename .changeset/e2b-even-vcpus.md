---
"@beachside/e2b": patch
---

Round template builds up to a CPU count E2B accepts. E2B takes 1 or an even number of vCPUs and at least 128 MiB, so `resources: { vcpus: 3 }` was refused; it now builds with 4.
