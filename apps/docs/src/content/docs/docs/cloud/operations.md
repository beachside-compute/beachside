---
title: Operations
description: Compare sandbox operation latency and failure rates across providers.
---

Open **Operations → Summary** to find slow or failing calls across your org. Select an operation to compare providers, median and 95th percentile durations, time spent in each phase and recent failures. Developers and owners can follow available [traces](/docs/cloud/tracing/) to investigate a single call.

An **unknown** outcome means the request may have taken effect. [Check the resource](/docs/guides/recovery/) before repeating a create or delete.

A [connected CLI](/docs/cloud/) or SDK with a [developer token](/docs/cloud/tokens/) sends summaries by default. Timings come from the calls themselves, so turning off tracing or using your own OpenTelemetry provider still leaves summaries enabled. Set `BEACHSIDE_CLOUD_OPERATIONS=0` or the SDK option `cloud: { operations: false }` to stop sending summaries while keeping fleet reporting.
