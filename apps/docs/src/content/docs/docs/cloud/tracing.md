---
title: Tracing
description: Send a sandbox trace to Cloud and find it in Operations.
---

Open **Operations → Traces** as a developer or owner to see how long a sandbox command took and which step failed. With a [connected CLI](/docs/cloud/), tracing is on by default. To request it explicitly on an existing sandbox named `web`, run

```sh
beachside exec web --trace -- echo hello
```

Open the trace from **Fleet** or search by sandbox, service, span name or trace ID. Check the time range and org if it's missing. Select a span in the waterfall for its duration, attributes, events and errors.

## Include your own spans

The [SDK](/docs/observability/#beachside-cloud-traces-nothing-to-install) records its own operations. For model and tool calls, use an instrumented agent such as [Pi](/docs/recipes/pi-tracing/). Inside the sandbox, use the injected OTLP settings and write-only token. [Extract TRACEPARENT](/docs/observability/#joining-agent-spans-inside-a-sandbox) to join the command's trace.

For an existing exporter on a trusted host, use OTLP/HTTP at `https://otlp.beachside.sh/v1/traces` with a [developer token](/docs/cloud/tokens/) as the bearer credential. Keep it out of the sandbox. Cloud retains traces with a verified `beachside.sandbox.id` in your org or a Beachside error span. Check the dropped spans notice for size, time and volume limits.

Use `--no-trace` or `BEACHSIDE_TRACES=0` to opt out. See [CLI tracing settings](/docs/cli/configuration/#hosted-tracing) and the separate [operation summaries](/docs/cloud/operations/).
