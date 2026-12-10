# Trace a local Pi run

The docs walk through this example as a recipe: [beachside.run/docs/recipes/pi-tracing/](https://beachside.run/docs/recipes/pi-tracing/).

From the repository root with Bun 1.3.14:

```sh
bun install --frozen-lockfile
bun run --cwd examples pi:trace --offline
```

The parent launches a separate Bun process embedding the pinned [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md). Pi's scripted provider supplies deterministic responses to the real Pi agent loop. Pi uses its file tools to write `4` followed by a newline to `answer.txt`, then reads it. The parent verifies the exact contents independently. Each run creates and removes its own temporary directory.

The example starts a loopback OTLP/HTTP receiver, checks that it received the expected span tree, and prints that tree alongside the run ID and trace ID. The offline command requires no model credentials, external viewer, or sandbox provider.

```text
demo.run (beachside-pi-demo)
  pi.run (beachside-pi-agent)
    pi.model (beachside-pi-agent)
    pi.tool.write (beachside-pi-agent)
    pi.model (beachside-pi-agent)
    pi.tool.read (beachside-pi-agent)
    pi.model (beachside-pi-agent)
  demo.verify (beachside-pi-demo)
```

## Live model

Choose a configured Pi model and use the provider's environment credentials or existing Pi credentials. Model calls may incur charges.

```sh
PI_TRACING_MODEL=provider/model-id bun run --cwd examples pi:trace
```

For OpenRouter, set `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL`, and `DEFAULT_MODEL` in an env file and pass `--openrouter`. Use a full OpenRouter model ID with tool support, such as `openai/gpt-6-luna`. For Luna, this example sends OpenRouter's `reasoning.effort: "none"` so Chat Completions tools are available. `PI_TRACING_MODEL` is also accepted in place of `DEFAULT_MODEL`. For direct calls use `https://openrouter.ai/api/v1`. For a credential broker use the broker's HTTPS base URL, such as `https://broker.example/gateway/openrouter`. Pi appends `/chat/completions` to that base path. [OpenRouter API reference](https://openrouter.ai/docs/api_reference/overview) · [GPT-6 Luna model](https://developers.openai.com/api/docs/models/gpt-6-luna)

```sh
bun --env-file="$HOME/.config/openrouter.env" --env-file="$HOME/.config/grafana.env" \
  examples/pi-tracing/main.ts --openrouter
```

For a live run through Kilo Gateway, put `KILO_API_KEY` and `DEFAULT_MODEL` in your external env file and use `--kilo`. Pi registers the configured model ID in memory and uses Kilo's OpenAI-compatible chat completions endpoint. [Kilo Gateway API reference](https://kilo.ai/docs/gateway/api-reference)

```sh
bun --env-file="$HOME/.config/kilo.env" --env-file="$HOME/.config/grafana.env" \
  examples/pi-tracing/main.ts --kilo
```

Load the Grafana env file to send traces to your stack. Omit it to use the built-in receiver when your shell has no OTLP endpoint configured.

The child uses only Pi's `read` and `write` tools, each restricted to the temporary `answer.txt` path. Pi loads model and credential configuration in live mode. It keeps the session in memory, skips local extension and context-file discovery, and disables Pi's install/update telemetry. The parent stops waiting and kills an unresponsive child after 90 seconds. A forced process kill can lose pending child spans.

The parent passes W3C `traceparent` and optional `tracestate` to the child through environment variables. The child extracts the context as a remote parent. The app puts the same UUID in `demo.run.id` on every span and marks spans with `demo.mode` (`scripted` or `live`). A `pi.model` span measures Pi's turn preparation and assistant response through Pi's session events. The spans carry provider, model and token counts where Pi reports them. The bridge exports status codes and omits prompts, assistant text, tool arguments and output, file contents, exception messages and credentials. Both processes await their OpenTelemetry provider shutdown to drain pending spans.

## Hosted Beachside Traces (no collector or tunnel)

With `BEACHSIDE_TOKEN` set, pass `--hosted` to send host, SDK, and Pi agent spans directly to Beachside Cloud (`https://otlp.beachside.sh`) with no Collector, Grafana stack, or tunnel:

```sh
bun run build:packages
BEACHSIDE_TOKEN=bst_... BOXD_ORG=your-org \
  bun --env-file="$HOME/.config/sandbar.env" --env-file="$HOME/.config/openrouter.env" \
  examples/pi-tracing/boxd.ts --hosted --openrouter
```

In `--hosted` mode, the host exports its own spans and Beachside SDK spans to `https://otlp.beachside.sh/v1/traces` using `BEACHSIDE_TOKEN`. When running Pi inside the sandbox, `sandbox.exec({ ..., trace: true })` asks Beachside Cloud for a write-only trace ingest token (`POST /api/orgs/:org/traces/tokens`) and injects `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, and `TRACEPARENT` into the guest command. Your org token never enters the sandbox. Boxd's network allowlist automatically includes `otlp.beachside.sh`. Open **Operations → Traces** in Beachside Cloud and find the printed trace ID.

## Run Pi in a Boxd sandbox

Provide `BOXD_API_KEY` in your Boxd env file and set `BOXD_ORG` to the key's organization. `BOXD_REGION` is optional. Build the workspace packages and load the Boxd, OpenRouter and Grafana configuration when launching the example.

```sh
bun run build:packages
BOXD_ORG=your-org bun --env-file="$HOME/.config/sandbar.env" \
  --env-file="$HOME/.config/openrouter.env" --env-file="$HOME/.config/grafana.env" \
  examples/pi-tracing/boxd.ts --openrouter
```

To use Kilo instead, load its env file and pass `--kilo`. Boxd also defaults to Kilo when no gateway flag is given.

The parent creates a Boxd microVM from the pinned Bun Debian image using Beachside's scoped sandbox API. It uploads the Pi entrypoint, its helpers and a manifest with exact direct dependency versions, then installs those dependencies. Only the Pi command receives the selected gateway's key, model, OTLP configuration, and W3C trace context. The Boxd key stays with the host. The sandbox can reach the npm registry, the selected gateway hostname, and the configured HTTPS OTLP endpoint.

The active `sandbox.run` span parents the Beachside SDK lifecycle, exec and file spans as well as the guest's `pi.run`. The demo sets `beachside.provider=boxd` on `sandbox.run`, `demo.verify`, and the guest's `pi.*` spans using the Boxd adapter name. Beachside SDK spans derive the label from the connected adapter. The demo spans also include `demo.run.id` and `demo.sandbox.id`. The parent reads `answer.txt` through Beachside before scoped destruction. The sandbox has a ten-minute provider expiry and uses its temporary machine filesystem without persistent volumes. The example prints the trace ID and sandbox ID for inspection.

The host exports Beachside SDK operation and phase durations, in-flight call counts, and file bytes over OTLP/HTTP. It flushes a final metrics batch at shutdown. Pi model and tool activity in the guest is exported as spans.

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to a base URL to send both signals to the same receiver. For example, `https://localotel.beachside.sh` sends traces to `/v1/traces` and metrics to `/v1/metrics` on that host. `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` takes a full URL and overrides the base for host metrics. Metrics use HTTP protobuf by default. Set `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL=http/json` for a JSON receiver. [OTLP endpoint rules](https://opentelemetry.io/docs/specs/otel/protocol/exporter/#endpoint-urls-for-otlphttp)

On November 20, 2026, a live Boxd run through OpenRouter used `openai/gpt-6-luna` at reasoning effort `none`. The host verified that `answer.txt` contained exactly `4\n`. OpenTelemetry Desktop Viewer showed 46 spans in one trace, including successful Pi model spans. A separate Boxd lookup confirmed the sandbox had been destroyed. Grafana Cloud accepted both OTLP export requests in an earlier Kilo run.

## View traces in a terminal

Install and run [otel-tui](https://github.com/ymtdzzz/otel-tui) in one terminal:

```sh
brew install ymtdzzz/tap/otel-tui
otel-tui --host 127.0.0.1
```

Send the demo trace to it from another terminal:

```sh
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces \
  bun run --cwd examples pi:trace --offline
```

With an external receiver, the command prints the run ID and trace ID. Use the trace ID to find the tree in the viewer.

## View Boxd traces and metrics on your desktop

Start [OpenTelemetry Desktop Viewer](https://github.com/CtrlSpice/otel-desktop-viewer). The browser UI opens on port 8000, and `--db` keeps traces between sessions.

```sh
otel-desktop-viewer --host 127.0.0.1 --db ./pi-traces.duckdb
```

Boxd needs an HTTPS endpoint it can reach. In a second terminal, expose only the OTLP/HTTP receiver using a temporary tunnel. The tunnel URL allows public submissions until you stop the tunnel. [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)

```sh
cloudflared tunnel --url http://127.0.0.1:4318
```

Replace the placeholder with the HTTPS URL from the tunnel. Load only the Boxd and OpenRouter env files. The invocation clears inherited Grafana headers, sends traces through the tunnel, and sends host metrics directly to the viewer.

```sh
BOXD_ORG=your-org \
OTEL_EXPORTER_OTLP_ENDPOINT= \
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://your-tunnel.trycloudflare.com/v1/traces \
OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://127.0.0.1:4318/v1/metrics \
OTEL_EXPORTER_OTLP_HEADERS= OTEL_EXPORTER_OTLP_TRACES_HEADERS= OTEL_EXPORTER_OTLP_METRICS_HEADERS= \
OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf \
  bun --env-file="$HOME/.config/sandbar.env" --env-file="$HOME/.config/openrouter.env" \
  examples/pi-tracing/boxd.ts --openrouter
```

Find the trace ID printed by the run in the viewer. Stop the tunnel when the run finishes.

## Forward to Grafana Cloud

In your Grafana Cloud stack, open the **OpenTelemetry** configuration. Set the stack-provided `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` in the shell. The base endpoint typically ends in `/otlp`. The exporter appends `/v1/traces`. If you set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, use the full path ending in `/otlp/v1/traces`. [Grafana Cloud OTLP setup](https://grafana.com/docs/grafana-cloud/send-data/otlp/send-data-otlp/)

```sh
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf bun run --cwd examples pi:trace --offline
```

External export defaults to OTLP/HTTP protobuf, which Grafana Cloud accepts. Set `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json` for a receiver expecting JSON. The built-in loopback receiver always uses JSON. [Grafana Cloud OTLP formats](https://grafana.com/docs/grafana-cloud/send-data/otlp/otlp-format-considerations/)

## Test

```sh
bun test examples/pi-tracing/pi-tracing.test.ts
```

The tests receive real exported OTLP batches and check the trace IDs, child parent IDs, run UUID, service names, success and error statuses, and remote `tracestate`. They also check that exports reach the receiver before each process exits, including a child that fails during model setup. A rejected export gives a nonzero command exit without printing the receiver response. A deterministic adapter and real Pi subprocess verify that Beachside SDK operations and Pi share the same sandbox root trace, that spans identify the provider, and that the host flushes SDK metrics to the configured endpoint. The tests use loopback sockets and skip live model calls.
