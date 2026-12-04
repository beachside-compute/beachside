---
"beachside": minor
"@beachside/cli": minor
"@beachside/adapter": patch
---

Report each sandbox's size and region to Beachside Cloud for cost estimates. The CLI and the SDK's cloud sync send optional `resources` (`{ vcpus, memoryMiB }`, observed through `SandboxInfo.resources` when the adapter reads it, else as requested) and `region` (the provider's own label) when they confirm a create. New `beachside suspend` and `beachside resume` commands use the provider's native suspension and record the sandbox as `suspended` while it sleeps; the SDK reports a confirmed `suspend()` and `resume()` on sandboxes it created the same way. Bound adapters expose the `resources` and `region` their config asks for, so the SDK can fall back to them. `fleetStatus("suspended")` is `"sleeping"`, as in the fleet. Needs a Beachside Cloud that accepts these fields.
