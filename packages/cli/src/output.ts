import {
  OutcomeUnknownError,
  BeachsideError,
  type RecoveryReference,
  type ResourceReference,
  type SandboxReference,
} from "beachside";
import { silentStatus, type ProgramStatus } from "./program-status";

/** A failure the CLI detected itself, before or around provider calls. */
export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
    readonly known?: Known,
    /** Whether an effect may already have happened; defaults to rejected (no effect). */
    readonly outcome: Outcome = code === "OUTCOME_UNKNOWN" ? "unknown" : "rejected",
    /** Per-item results for batch commands that stopped partway. */
    readonly details?: BatchDetails,
    /** Whether the same call may succeed if tried again, such as a rate limit from beachbar. */
    readonly retryable = false,
  ) {
    super(message);
    this.name = "CliError";
  }
}

export type ExecSummary = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
};

export type BatchItem = { name: string; result: string; reason?: string };

export type BatchDetails = {
  removed: BatchItem[];
  skipped: BatchItem[];
  failed: (BatchItem & { code: string })[];
};

export function usage(message: string, hint?: string): CliError {
  return new CliError("USAGE", message, hint);
}

export type Known = {
  sandbox?: string;
  /** The image record an uncertain `beachside image build` keeps. */
  image?: string;
  /** The snapshot record an uncertain `beachside snapshot create` or `rm` keeps. */
  snapshot?: string;
  /** The snapshot a capture made when recording it failed. */
  snapshotReference?: ResourceReference;
  reference?: SandboxReference | null;
  /** The beachbar token id a sandbox the store does not know still carries. */
  boardToken?: string;
  /** The SDK's operation reference for an uncertain create; `beachside rm` uses it to recover. */
  recovery?: RecoveryReference;
  /** The command's captured result when a later step (cleanup, exit status) failed. */
  exec?: ExecSummary;
  /** The flags or variables a command that never asks questions still needs, such as init's. */
  missing?: string[];
};

export type Outcome = "rejected" | "unknown" | "partial";

export type ErrorReport = {
  code: string;
  message: string;
  retryable: boolean;
  outcome: Outcome;
  hint?: string;
  known?: Known;
  details?: BatchDetails;
};

/** Codes whose effect may already have happened, so blind retry is unsafe. */
const uncertainEffects = new Set(["possible", "unknown", "partial", "applied"]);

export function describeError(cause: unknown): ErrorReport {
  if (cause instanceof CliError)
    return {
      code: cause.code,
      message: cause.message,
      retryable: cause.retryable && cause.outcome === "rejected",
      outcome: cause.outcome,
      hint: cause.hint,
      known: cause.known,
      details: cause.details,
    };

  if (cause instanceof BeachsideError) {
    const partial = cause.outcome?.status === "partial";

    let known: Known | undefined;

    if (cause.outcome && "sandbox" in cause.outcome && cause.outcome.sandbox)
      known = { reference: cause.outcome.sandbox };

    if (cause.reference)
      known = {
        ...known,
        ...(!known?.reference &&
          cause.reference.sandboxReference && { reference: cause.reference.sandboxReference }),
        recovery: cause.reference,
      };

    const outcome: Outcome = partial
      ? "partial"
      : cause instanceof OutcomeUnknownError || uncertainEffects.has(cause.effect)
        ? "unknown"
        : "rejected";

    return {
      code: partial ? "PARTIAL" : cause.code,
      message: cause.message,
      retryable: outcome === "rejected" && cause.retryable,
      outcome,
      known,
    };
  }

  // Local file errors (a missing --stdin-file, an unreadable cp source) happen before any effect.
  const local = cause instanceof Error && "syscall" in cause && "code" in cause;

  if (local)
    return {
      code: "LOCAL_IO",
      message: cause.message,
      retryable: false,
      outcome: "rejected",
    };

  return {
    code: "INTERNAL",
    message: cause instanceof Error ? cause.message : String(cause),
    retryable: false,
    outcome: "unknown",
  };
}

const managementExitCodes = new Map([
  ["USAGE", 2],
  ["LOCAL_IO", 2],
  ["INVALID_ARGUMENT", 2],
  ["NOT_FOUND", 3],
  ["UNSUPPORTED", 4],
  ["ADAPTER_NOT_INSTALLED", 4],
  ["ADAPTER_LOAD_FAILED", 4],
  ["ADAPTER_INSTALLER_MISSING", 4],
  ["LIMIT_REACHED", 4],
  ["SECRET_TOOL_MISSING", 4],
  ["BEACHBAR_NOT_INSTALLED", 4],
  ["SECRET_UNAVAILABLE", 5],
  ["UNAUTHENTICATED", 5],
  ["FORBIDDEN", 5],
  ["SETUP_FAILED", 9],
]);

/** The exit code a rejected failure with this code gets, such as 5 for UNAUTHENTICATED. */
export function exitCodeFor(code: string): number {
  return managementExitCodes.get(code) ?? 1;
}

/** Exit codes for commands other than exec and run. */
export function managementExitCode(report: ErrorReport): number {
  if (report.outcome === "partial") return 8;

  if (report.outcome === "unknown") return report.code === "INTERNAL" ? 1 : 6;

  if (report.retryable) return 7;

  return managementExitCodes.get(report.code) ?? 1;
}

/**
 * exec, sh and run pass the remote exit code through, so every CLI-side failure is 125.
 * Native deadlines give no portable "the command was stopped" evidence, so there is no 124.
 */
export function commandExitCode(): 125 {
  return 125;
}

/** Credential values this invocation resolved; the CLI's own messages never print them. */
const secretValues = new Set<string>();

/** Shorter values (a region, a flag) are too likely to match ordinary words to redact safely. */
const MIN_SECRET_LENGTH = 8;

/**
 * Remember a resolved credential so `redact` removes it, and the encodings an error message
 * may carry it in (base64, URL-encoded), from everything the CLI itself prints.
 */
export function registerSecret(value: string): void {
  if (value.length < MIN_SECRET_LENGTH) return;

  const base64Value = Buffer.from(value).toString("base64");
  const paddingStart = base64Value.indexOf("=");

  secretValues.add(value);
  secretValues.add(paddingStart === -1 ? base64Value : base64Value.slice(0, paddingStart));
  secretValues.add(encodeURIComponent(value));
}

/** The text with every registered secret replaced by `[redacted]`, longest first. */
export function redact(text: string): string {
  let result = text;

  for (const value of [...secretValues].sort((a, b) => b.length - a.length))
    result = result.split(value).join("[redacted]");

  return result;
}

export type UpdateNotice = {
  current: string;
  latest: string;
  command: string;
};

export type TraceNotice = {
  traceId: string;
  traceUrl?: string;
};

export type Streams = {
  stdout: (text: string | Uint8Array) => void;
  /** Resolves once the stream can take more; streaming writers await it so output stays bounded. */
  ready?: (stream: "stdout" | "stderr") => Promise<void>;
  stderr: (text: string | Uint8Array) => void;
};

export class Output {
  /** Optional CLI update notice attached to `--json` success envelopes when a newer release is cached. */
  update?: UpdateNotice;
  /** Trace metadata recorded when Cloud tracing ran for this command. */
  trace?: TraceNotice;

  constructor(
    readonly json: boolean,
    readonly streams: Streams,
    /** Terminal tab status (OSC 7501); silent unless stderr is a terminal that wants it. */
    readonly status: ProgramStatus = silentStatus,
  ) {}

  /** Print the command's single result: a JSON envelope or the human text. */
  success<T>(data: T, human: string): void {
    if (this.json)
      this.stdout(
        `${JSON.stringify({
          ok: true,
          data,
          ...(this.trace && {
            traceId: this.trace.traceId,
            ...(this.trace.traceUrl && { traceUrl: this.trace.traceUrl }),
          }),
          ...(this.update && { update: this.update }),
        })}\n`,
      );
    else if (human) this.stdout(human.endsWith("\n") ? human : `${human}\n`);
  }

  failure(report: ErrorReport): void {
    if (this.json) {
      this.stdout(
        `${JSON.stringify({
          ok: false,
          error: report,
          ...(this.trace && {
            traceId: this.trace.traceId,
            ...(this.trace.traceUrl && { traceUrl: this.trace.traceUrl }),
          }),
        })}\n`,
      );

      return;
    }

    this.stderr(`beachside: ${report.message}\n`);

    if (report.hint) this.stderr(`hint: ${report.hint}\n`);

    if (report.outcome === "unknown" && report.code !== "INTERNAL")
      this.stderr(
        "The operation may have taken effect; inspect before retrying (beachside ls, beachside inspect).\n",
      );

    if (report.known?.reference)
      this.stderr(`known sandbox reference: ${JSON.stringify(report.known.reference)}\n`);
    else if (report.known?.recovery)
      this.stderr(`operation recovery reference: ${JSON.stringify(report.known.recovery)}\n`);

    for (const item of report.details?.removed ?? []) this.stdout(`${item.name}\n`);

    for (const item of report.details?.skipped ?? [])
      this.stderr(`skipped ${item.name}: ${item.reason ?? item.result}\n`);

    for (const item of report.details?.failed ?? [])
      this.stderr(`failed ${item.name}: ${item.code} ${item.reason ?? ""}\n`);
  }

  /** A diagnostic that is also data: one JSON line on stderr with --json, else the text. */
  event(event: string, data: Record<string, string | number | null>, human: string): void {
    this.stderr(this.json ? `${JSON.stringify({ event, ...data })}\n` : `${human}\n`);
  }

  /** Diagnostics never go to stdout, so stdout stays parseable. */
  note(text: string): void {
    this.stderr(`${text}\n`);
  }

  // The CLI's own text passes through `redact`; remote command bytes are written untouched.
  private stdout(text: string): void {
    this.streams.stdout(redact(text));
  }

  private stderr(text: string): void {
    this.streams.stderr(redact(text));
  }
}
