# Output helpers and bounded-exec timeout clarity

Implementation contract · Updated October 1, 2026 · SDK helpers merged in PR #53; timeout documentation and offline fixtures merged in PR #54

This contract distinguishes capture, display and timeout evidence. Exact signatures live in the [SDK exports](../packages/sdk/src/index.ts) and current usage in the [files/output guide](../apps/docs/src/content/docs/docs/guides/files-and-output.md). The [current process IO contract](process-io-dx.md) owns additive process profiles and exec callbacks. Requested streaming runtime deadlines remain unsupported. Follow the [ordinary result/error contract](sdk-recovery-dx.md).

## October 11 default correction (merged #86–#87)

No-argument `outputText`, `stdoutText` and `stderrText` decode all supplied/captured bytes, including complete JSON larger than 16 KiB. `{ full: true }` remains supported. Explicit numeric limits retain byte-prefix, UTF-8 replacement and ellipsis semantics; structured previews retain the 16,384-byte default and independent `shortened` flag. No capture cap, provider call or `truncated` evidence changes. Tests cover large JSON, UTF-8 boundaries, invalid options, recovered/error results and existing overloads. Guides teach default decoding with an explicit capture-completeness check and previews for display. Release metadata records this deliberate default compatibility change after read-only registry verification. The helper contract below incorporates this correction. Read-only npm registry verification on October 11 returned HTTP 404 for `beachside`; the manifest was then `0.0.0`. This unpublished correction is now included in the prepared 0.1.0 release (#96), rather than a published-major migration.

Bounded E2B execution must preserve a validated exit read before output retrieval fails, with available output and honest truncation. Observation may read an existing receipt again, but never submit execution again to recover output. Inject stdout/stderr retrieval failures after status confirmation in tests.


## Captured bytes and display

The public [SDK implementation](../packages/sdk/src/resource.ts) returns `ExecOutput` with byte arrays, `exitCode`, `truncated`, and `stdoutText(maxBytes?)` / `stderrText(maxBytes?)`. Exported `outputText(bytes, maxBytes?)` implements both methods. With no limit (including explicit `undefined`), each decodes **all supplied/captured bytes** with `new TextDecoder()` and adds no suffix. An explicit numeric limit decodes that byte prefix and appends `…` when provided bytes exceed the prefix. Numeric limits are safe integers **0–1,048,576**; invalid limits throw `RangeError`. An intact 20 KiB stdout decodes completely by default; an explicit bounded display can still add an ellipsis while `truncated === false`.

`exec` capture defaults to **1,048,576 bytes combined**, accepting integers **0–1,048,576** (subject to the adapter's advertised maximum). `deadlineSeconds` defaults to **300**, accepting integers **1–3,600**. Invalid exec input uses existing `INVALID_ARGUMENT`; unsupported adapter limits use `UNSUPPORTED` before submission. These defaults and validation stay unchanged.

The [adapter collector](../packages/adapter/src/runtime.ts) preserves stdout first and allocates the remainder to stderr; this is not a chronological merge or an equal per-stream budget. Its collectors may temporarily hold separately bounded streams. `truncated` combines provider loss with collector loss or unproven EOF: a byte array exactly at the bound can be complete, but a stream reaching the bound is cancelled without waiting to prove EOF and is marked truncated. A zero-byte stream budget likewise leaves EOF unproven. `false` means no capture loss was reported or detected, not proof that the application produced all intended output, UTF-8 was valid, or a downstream display was complete.

| Adapter | Capture boundary at audited revision |
| --- | --- |
| E2B | [Wrapper/status and file reads](../packages/providers/e2b/src/index.ts) redirect raw stdout/stderr to private files, then read stdout up to the bound and stderr with the remainder. Read probes detect extra bytes. The bound limits returned capture, **not remote file growth**. |
| Daytona | [Capture wrapper/frame parser](../packages/providers/daytona/src/index.ts) keep at most bound+1 bytes per stream and drain the rest; frame counts detect loss. Returned output uses stdout then stderr remainder. |
| Modal | [Router wire collector](../packages/providers/modal/src/router-wire.ts) bounds collection, then trims stderr to the stdout remainder and carries loss flags. |
| Vercel | [Node capture helper](../packages/providers/vercel/src/capture.ts) bounds combined raw pipe bytes as chunks arrive, drains excess and stores a private base64 receipt. Receipt decoding preserves separate stdout/stderr bytes and validates the total bound; no native text-log reconstruction. |
| Fake | [Fixture engine](../packages/providers/fake/src/engine.ts) selects stdout prefix then stderr remainder. This qualifies SDK behavior, not native deadlines. |

A display helper operates on captured bytes only. It neither reads more output nor contacts a provider. Capture truncation and display shortening are independent. No per-stream capture-loss flags, combined text helper, or streaming fidelity changes are added here.

## Selected helper API

The SDK retains the existing no-argument and numeric signatures and exports these overloads/methods through `beachside`. The October 11 correction changes only the no-argument text default:

```ts
export type OutputPreview = { text: string; shortened: boolean };

// Existing exported helper, with one new overload:
export function outputText(bytes: Uint8Array, maxBytes?: number): string;
export function outputText(bytes: Uint8Array, options: { full: true }): string;

// ExecOutput methods:
stdoutText(maxBytes?: number): string;
stdoutText(options: { full: true }): string;
stderrText(maxBytes?: number): string;
stderrText(options: { full: true }): string;
stdoutPreview(options?: { maxBytes?: number }): OutputPreview;
stderrPreview(options?: { maxBytes?: number }): OutputPreview;
```

No-argument decoding and `{ full: true }` decode **all provided/captured bytes** with no synthetic suffix, still using `new TextDecoder()`. It does not require a numeric display bound or recover missing capture. The standalone full overload can decode any supplied `Uint8Array`; the exec capture cap is not an arbitrary decoder-input cap. Full decode allocates a string proportional to input size.

Preview defaults to 16,384 bytes, accepts the same numeric range including zero, and returns the exact text of an explicitly bounded text helper, including `…` when shortened. `shortened = bytes.length > maxBytes` concerns this stream only and never incorporates `result.truncated`. For empty input it returns `{ text: "", shortened: false }`; nonempty input with zero returns `{ text: "…", shortened: true }`. Exact-bound input has no suffix and `shortened: false`, regardless of capture loss. Stdout/stderr use identical independent display rules.

All decoding is UTF-8 with replacement, not fatal decoding: invalid sequences and an incomplete multibyte sequence at a preview byte boundary produce U+FFFD. Full decode also replaces an incomplete captured suffix, including one caused by capture loss. The standard decoder consumes an initial UTF-8 BOM. Limits count input bytes, not characters or encoded bytes of the resulting string; replacement and the suffix can make rendered UTF-8 longer than the input limit. Do not change to code-point-aligned clipping in this compatibility slice. For strict parsing, callers can use `new TextDecoder("utf-8", { fatal: true }).decode(result.stdout)`.

Only `{ full: true }` is accepted for the new full mode. Reject `full: false`, mixed `{ full: true, maxBytes: ... }`, unknown fields, null, and malformed option objects with `RangeError`; preview objects allow only optional `maxBytes`, using existing limit validation. Typed callers are constrained by the overloads; JavaScript input must also be validated. Omitted/undefined text options decode all input; omitted/undefined preview options retain the 16 KiB display default. No new SDK error class or provider mutation is involved.

Why this surface: the full overload extends the three existing decoding entrypoints consistently, avoiding a second family of `*FullText` names. Structured previews solve the separate need to detect display loss without inspecting a literal ellipsis. Keep the two convenient result methods; do not also export a standalone `outputPreview` without an actual use case. Existing numeric text calls remain supported bounded-display conveniences. Existing `{ full: true }` calls need no migration; callers that relied on no-argument shortening should use a preview or an explicit numeric limit.

The original preview/full additions changed the structural `ExecOutput` type: code manually constructing it must implement the two new methods (including custom fixtures). Adapter authors continue returning `ExecValue` byte arrays, so their public contract does not change. The central result constructor gives recovered outputs and `NonzeroExitError.result` / `NoExitCodeError.result` the same methods. Existing functions accepting `ExecOutput` continue to work; preserve assignability of its old numeric methods.

### Usage

```ts
const result = await box.exec(["cat", "/home/user/report.json"]);
const preview = result.stdoutPreview({ maxBytes: 4096 });
console.log(preview.text);
if (preview.shortened) console.log("Display shortened; captured bytes remain available");
if (result.truncated) throw new Error("Captured report may be incomplete");
const report = JSON.parse(result.stdoutText());
const diagnostic = result.stderrPreview();
console.error(diagnostic.text);
```

`truncated === false` is necessary for this capture-completeness guard but does not establish valid JSON or UTF-8. Parsing may still fail normally. Never parse the bounded display string: even raising its bound cannot recover discarded capture. A genuine ellipsis in command output is not evidence of shortening.

## Four distinct timeout boundaries

| Boundary | Meaning in this SDK |
| --- | --- |
| Caller waiting | `exec(input, { signal })`, `submitExec` and operation `wait({ signal })` stop local waiting. After submission, `WAIT_ABORTED` carries effect possible and the existing reference. This does not kill compute. `exec` waits through submission and polling; there is **no automatic total wall-clock timer** derived from `deadlineSeconds`. |
| Request/RPC | Provider client/HTTP observation limits. Includes preflight/setup/read latency and can fail without exit evidence. An exception is not a termination receipt. |
| Remote execution | Daytona exposes a documented server execution timeout; Modal sends a native process timeout with a documented runtime bound. E2B's audited mapping has an RPC timeout, without established runtime enforcement. No portable process-tree termination promise follows. |
| Sandbox expiry | E2B and Modal `timeoutSeconds` (each default 900) and Daytona `ttlMinutes` (default 15) configure separate sandbox lifetime. Expiry may interrupt execution/output; command deadline does not configure or extend sandbox expiry. |

For a caller wall-clock budget today, provide a signal explicitly:

```ts
const result = await box.exec(
  { command: { kind: "argv", argv: ["node", "job.js"] }, deadlineSeconds: 10 },
  { signal: AbortSignal.timeout(15_000) },
);
```

The 15-second signal stops local waiting; it makes no remote termination guarantee. `deadlineSeconds: 10` retains provider-specific behavior below. The ordinary recovery API can observe a saved execution reference without replay; it is not a process handle, guaranteed output retention, or command termination API.

### E2B: exact pinned source versus descriptive docs

Beachside pins **`e2b@2.51.0`** in [package.json](../packages/providers/e2b/package.json) and `bun.lock`; control-plane retries are disabled. [Transport `run`](../packages/providers/e2b/src/transport.ts) first uses the merged non-resuming guest attachment: a bounded authenticated detail GET, checks for running state, `autoResume === false`, token/version and trusted domain, and local `new Sandbox` construction. It then passes `deadlineSeconds * 1000` as both `timeoutMs` and `requestTimeoutMs` to foreground `commands.run`. It does not call `Sandbox.connect` or POST connect. This is the merged PR #38 attachment prerequisite; this spec does not redesign it or relax its external lifecycle-policy race limitation.

Read-only inspection of the installed [published 2.51.0 bundle](https://unpkg.com/e2b@2.51.0/dist/index.mjs) and [source map](https://unpkg.com/e2b@2.51.0/dist/index.mjs.map), checked September 30, 2026, establishes:

- `sandbox/commands/index.ts`: `run` calls `start` then `CommandHandle.wait`. `start` places `timeoutMs` in the **ConnectRPC call options**, not the process configuration payload.
- `connectionConfig.ts`: `setupRequestController(requestTimeoutMs)` bounds the start handshake. `clearStartTimeout()` runs when the process-start event/PID arrives. It is not a second full-runtime timer after that acknowledgement.
- `sandbox/commands/commandHandle.ts`: transport/iteration failure rejects wait; cleanup aborts the local controller. `handleKill` is a separate explicit method and is not invoked by these timeout paths. Error mapping describes `DeadlineExceeded` as a long-running-request limit.

The official [versioned 2.6.2 reference](https://docs.e2b.dev/sdk-reference/js-sdk/v2.6.2/commands), checked September 30, 2026, describes `timeoutMs` as a command timeout and `requestTimeoutMs` as an API request timeout. That older descriptive reference is **not the pin** and does not establish remote killing. A 2.51.0 reference page was unavailable during this audit; use the exact published artifact for version-specific evidence.

**Conclusion/inference:** the native client evidence establishes observation deadlines, not a command-runtime guarantee. It does not establish how every deployed envd reacts to RPC cancellation; remote termination at this boundary remains unverified. The command **may still run** after observation stops. Beachside redirects output/status to files and returns pending on run/read errors, then polls the existing receipt. Polling can later succeed or remain pending; the original 300-second deadline is not a total SDK wait bound. Setup/attachment, status and output reads have their own timeouts and add latency.

### Daytona: documented termination, limited deployed evidence

There is **no pinned Daytona SDK** in this implementation. Beachside uses direct REST, with [native DTO/fixture evidence](../packages/providers/daytona/src/daytona.test.ts) based on **REST 0.218.0**. [Driver exec](../packages/providers/daytona/src/index.ts) submits `/process/execute` with `{ command: captureWrapper, cwd, timeout: deadlineSeconds }`. The local HTTP abort is `(deadlineSeconds + 10) * 1000`, after preflight. [Adapter receiptDeadline](../packages/providers/daytona/src/adapter.ts) uses that same window after submission; it guides receipt observation, not remote killing or a total SDK wall-clock timer.

The official [TypeScript process reference](https://www.daytona.io/docs/en/typescript-sdk/process/), checked September 30, 2026 (unversioned current docs), explicitly documents termination when the execution timeout elapses and distinguishes it from client-wide request timeout. The official [troubleshooting REST example](https://www.daytona.io/docs/en/troubleshooting/) sends the same `timeout` field to `/process/execute` and identifies process execution timeouts. These are provider-documented intent, **not live qualification of Beachside's wrapper** or proof for every 0.218 deployment.

**Conclusion:** Daytona has a documented server command-termination guarantee, and Beachside sends its timeout field separately from HTTP waiting. This audit has not verified the deployed server implementation, process-group/descendant coverage, or wrapper cleanup/receipt behavior on forced termination. The wrapper runs capture readers, a child command, waits and frame emission; even documented wrapper termination does not prove every descendant stopped or that a usable command exit frame was delivered. HTTP timeout/loss alone establishes neither target exit nor absence of side effects. Beachside catches that failure as an uncertain response and investigates the existing receipt; do not infer exit status or timeout cause.

### Modal: native process timeout and separate local observation

Beachside pins **`modal@0.10.1`** in [package.json](../packages/providers/modal/package.json). The [adapter](../packages/providers/modal/src/adapter.ts) forwards `deadlineSeconds` to `transport.start({ timeoutSeconds })`, with a separate local `AbortSignal.timeout((deadlineSeconds + 5) * 1000)` shared by start and initial result observation. That timer begins before task/router lookup, not at confirmed process start. Later observations use their own adapter-context deadline; neither window is a total SDK wait limit. Sandbox creation independently passes `config.timeoutSeconds * 1000` (default 300; accepted 60–3,600 seconds) to native `experimentalCreate({ timeoutMs })`.

The [router wire](../packages/providers/modal/src/router-wire.ts) sends the process limit as protobuf field 6 of `TaskExecStart`. Read-only inspection of the [published 0.10.1 bundle](https://unpkg.com/modal@0.10.1/dist/index.js), checked September 30, 2026, identifies this field as `TaskExecStartRequest.timeoutSecs`; the native SDK's `buildTaskExecStartRequestProto` maps process `timeoutMs` to the same field. Beachside uses the audited private router directly rather than the SDK's command-retry path. Local abort cancels router RPCs via `call.cancel()` and closes local channels; it does not call sandbox termination. Control-plane lookups check cancellation before/after awaits, without proving immediate cancellation of an in-flight lookup. The [official command guide](https://modal.com/docs/guide/sandbox-spawn), checked September 30, 2026 (unversioned current docs), documents that an exec command runs for at most its configured timeout. The [sandbox lifetime guide](https://modal.com/docs/guide/sandboxes) describes a separate maximum lifetime.

**Conclusion:** Modal has a documented process runtime bound and a distinct native timeout field, unlike E2B's RPC-only mapping. This is not live qualification of the pinned private-router integration or proof of descendant/process-group termination. A local timeout or lost start acknowledgement leaves effect possible and submission pending; observation reuses the original exec ID without another start. `result()` awaits exit evidence and both output streams together, so exit success plus lost output can still leave the public outcome unconfirmed. Missing exit/signal evidence rejects rather than inventing success. The [native-router fixtures](../packages/providers/modal/src/router-wire.test.ts) assert field 6, one start after lost acknowledgement, original-ID observation, and local abort/close without replay; [adapter fixtures](../packages/providers/modal/src/adapter.test.ts) cover reopened results. These are offline boundary evidence, not a live termination guarantee.

## Effects, completion and unavailable output

Keep existing `NonzeroExitError` (`NONZERO_EXIT`, result/effect applied), `NoExitCodeError` (`EXIT_STATUS_UNKNOWN`, result/effect applied), `OutcomeUnknownError` (`OUTCOME_UNKNOWN`, reference/effect possible) and post-submission `WaitAbortedError` (`WAIT_ABORTED`, reference/effect possible). A definitive pre-dispatch invalid/unsupported request has no command effect. A timer exception after dispatch does not prove an exit code, signal, runtime timeout cause, or permission to rerun.

Completion and output are separate evidence. After E2B `readExecution` validates the existing status marker, a stdout/stderr read failure preserves the confirmed exit, returns any successfully read stream within the combined capture budget, and sets `truncated: true`. An unavailable stream is empty; an empty stream with `truncated: true` must not be treated as proof the command emitted no output. Ordinary nonzero-result handling still applies. The execution is never replayed. A completed operation caches this evidence; later log availability does not revise it. Missing or invalid status still cannot establish completion.

Daytona can complete while the HTTP response or receipt is unavailable/malformed; Modal can complete while a router output stream is unavailable. Receipt absence is not proof that a command never ran. The E2B correction does not establish independent exit reporting on every provider.

The local output helpers do not alter result/error semantics. The E2B correction preserves validated confirmed exit through output failure and reuses `ExecOutput.truncated` and existing nonzero-result errors; no new outcome or recovery API is added. Never downgrade an already returned/cached confirmed result because a subsequent display/helper call fails. Helper validation/parsing errors are local application errors and cannot revise the exec outcome. No automatic resubmission, supervisor, destroy-on-timeout workaround, journal, persistence hook or generic recovery system is proposed.

## Regression and qualification boundary

Output helpers (#53) are local and have deterministic/packed coverage: preserved numeric limits and full overloads, complete default decoding, independent streams, empty/zero/exact bounds, malformed options, literal ellipsis, split/invalid UTF-8, BOM and capture/display independence. Ordinary, recovered and error-carried results share the constructor. Helpers cannot alter a confirmed execution outcome.

Timeout documentation and fixtures (#54) establish exact request/native timeout fields, disabled retries, one dispatch through lost response, local abort without kill/destroy, delayed original-reference recovery and confirmed E2B command status with failed stdout, stderr or both returning incomplete capture without losing exit. Pinned-client fixtures distinguish start-handshake and RPC observation timers; Modal router fixtures distinguish native process timeout from sandbox lifetime. No fixture timeout proves deployed termination or descendant cleanup.

Native enforcement requires separate deployed evidence and a deliberate compatibility contract before changing `deadlineSeconds`. Process IO preserves independent exit/output evidence; bounded E2B exec now preserves validated status through unavailable output, while the Daytona/Modal receipt limitations above remain. Live behavior, paid calls and enforcement changes require separately authorized qualification.
