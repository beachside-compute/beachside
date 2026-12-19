# @beachside/pi-otel

Send Pi runs, model calls and tool calls to an OpenTelemetry collector over OTLP/HTTP (JSON). Works with Beachside Cloud or your own collector.

```sh
pi install npm:@beachside/pi-otel
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 pi -p "Summarize this repository"
```

For a single run in a [Beachside sandbox](https://beachside.run/docs/), pass `--trace` to `beachside run` and run this inside the sandbox with Pi installed.

```sh
pi -e npm:@beachside/pi-otel -p "Summarize this repository"
```

Pi joins the sandbox trace through `TRACEPARENT` and `TRACESTATE`. Without a parent, each run starts a trace. The extension uses the standard OTLP headers for authentication. Set `OTEL_SERVICE_NAME` to identify the agent in your collector. It defaults to `pi`.

| Span | What it records |
| --- | --- |
| `pi.run` | Duration and status of one run |
| `pi.model` | Provider, model, input and output token counts |
| `pi.tool.<name>` | Tool name, duration and status |

Prompts, model output, tool arguments, results and error messages stay out of spans. Use `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` for a complete traces URL instead of the base endpoint. With neither endpoint configured, or with `OTEL_SDK_DISABLED=true`, the extension stays inactive.
