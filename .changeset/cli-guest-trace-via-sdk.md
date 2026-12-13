---
"beachside": patch
"@beachside/cli": patch
---

Delegate CLI guest OTLP trace environment injection to the SDK (`autoGuestTrace: true`), add `cloud.onTraceToken` and `runSetup({ trace })` to the SDK, and collapse `packages/cli/src/trace.ts` to thin CLI span and policy wiring.
