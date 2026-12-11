import { describe, expect, test } from "bun:test";
import {
  BeachsideError,
  FilesystemError,
  OutcomeUnknownError,
  SetupFailedError,
  UnsupportedFeatureError,
  WaitAbortedError,
  type OperationOutcome,
  type RecoveryReference,
} from "beachside";
import { CliError, describeError, managementExitCode } from "../src/output";

const scope = { authority: { kind: "account", id: "one" }, partition: {} };

const reference: RecoveryReference = {
  version: 2,
  mode: "direct",
  provider: "fixture",
  kind: "create",
  scope,
  operationId: "op-1",
  submissionId: "sub-1",
  invocationKey: "key-1",
};

const partialOutcome: OperationOutcome = {
  kind: "snapshot_capture",
  status: "partial",
  snapshot: {
    version: 1,
    kind: "snapshot",
    provider: "fixture",
    nativeId: "snap-1",
    scope,
    ownership: "verified-created",
  },
  capture: { preserve: "filesystem", interruption: "stop", restoreExecution: "fresh" },
  source: {
    state: "stopped",
    connections: "dropped",
    observedAt: "2026-09-30T12:00:00.000Z",
  },
  restart: { status: "failed" },
};

describe("describeError and managementExitCode", () => {
  test.each(["UNAVAILABLE", "RATE_LIMIT", "TIMEOUT", "CAPACITY"] as const)(
    "marks BeachsideError(%s, effect: 'none') as retryable with exit code 7",
    (code) => {
      const report = describeError(new BeachsideError(code, "transient failure", "none"));

      expect(report).toMatchObject({
        code,
        message: "transient failure",
        retryable: true,
        outcome: "rejected",
      });
      expect(managementExitCode(report)).toBe(7);
    },
  );

  test.each(["possible", "applied", "partial", "unknown"] as const)(
    "marks BeachsideError(TIMEOUT, effect: %s) as non-retryable unknown with exit code 6",
    (effect) => {
      const report = describeError(new BeachsideError("TIMEOUT", "timed out", effect));

      expect(report).toMatchObject({
        code: "TIMEOUT",
        retryable: false,
        outcome: "unknown",
      });
      expect(managementExitCode(report)).toBe(6);
    },
  );

  test("marks BeachsideError with partial outcome as non-retryable PARTIAL with exit code 8", () => {
    const report = describeError(
      new BeachsideError("UNAVAILABLE", "capture kept, restart failed", "none", partialOutcome),
    );

    expect(report).toMatchObject({
      code: "PARTIAL",
      retryable: false,
      outcome: "partial",
    });
    expect(managementExitCode(report)).toBe(8);
  });

  test.each([
    ["INVALID_ARGUMENT", 2],
    ["NOT_FOUND", 3],
    ["UNSUPPORTED", 4],
    ["UNAUTHENTICATED", 5],
    ["FORBIDDEN", 5],
    ["CONFLICT", 1],
    ["CLIENT_CLOSED", 1],
    ["INTERNAL", 1],
  ] as const)(
    "marks permanent BeachsideError(%s) as non-retryable with exit code %d",
    (code, exitCode) => {
      const report = describeError(new BeachsideError(code, "rejected", "none"));

      expect(report).toMatchObject({
        code,
        retryable: false,
        outcome: "rejected",
      });
      expect(managementExitCode(report)).toBe(exitCode);
    },
  );

  test("handles BeachsideError subclasses consistently with cause.retryable", () => {
    const unknown = describeError(new OutcomeUnknownError(reference));
    const aborted = describeError(new WaitAbortedError(reference, new Error("stop")));
    const unsupported = describeError(new UnsupportedFeatureError("fork", ["unsupported"]));

    const setupFailed = describeError(
      new SetupFailedError(
        "setup",
        { index: 0, total: 1, name: "init" },
        { exitCode: 1, stdoutTail: "", stderrTail: "err", reason: "exited 1" },
      ),
    );

    const fsRetryable = describeError(
      new FilesystemError("TIMEOUT", "read timed out", {
        source: "/tmp/file",
        effect: "none",
      }),
    );

    const fsUncertain = describeError(
      new FilesystemError("TIMEOUT", "write timed out", {
        destination: "/tmp/file",
        effect: "possible",
      }),
    );

    const sandboxRef = {
      version: 1 as const,
      kind: "sandbox" as const,
      provider: "fixture",
      scope,
      nativeId: "sb-1",
      ownership: "verified-created" as const,
    };

    const cloudWriteRef: RecoveryReference = {
      ...reference,
      sandboxId: "sb-1",
      sandboxReference: sandboxRef,
    };

    const cloudWriteFailed = describeError(
      new BeachsideError(
        "CLOUD_WRITE_FAILED",
        "cloud write failed after provider mutation",
        "applied",
        undefined,
        cloudWriteRef,
      ),
    );

    expect(unknown).toMatchObject({
      code: "OUTCOME_UNKNOWN",
      retryable: false,
      outcome: "unknown",
    });
    expect(managementExitCode(unknown)).toBe(6);

    expect(aborted).toMatchObject({ code: "WAIT_ABORTED", retryable: false, outcome: "unknown" });
    expect(managementExitCode(aborted)).toBe(6);

    expect(unsupported).toMatchObject({
      code: "UNSUPPORTED",
      retryable: false,
      outcome: "rejected",
    });
    expect(managementExitCode(unsupported)).toBe(4);

    expect(setupFailed).toMatchObject({
      code: "SETUP_FAILED",
      retryable: false,
      outcome: "unknown",
    });
    expect(managementExitCode(setupFailed)).toBe(6);

    expect(fsRetryable).toMatchObject({ code: "TIMEOUT", retryable: true, outcome: "rejected" });
    expect(managementExitCode(fsRetryable)).toBe(7);

    expect(fsUncertain).toMatchObject({ code: "TIMEOUT", retryable: false, outcome: "unknown" });
    expect(managementExitCode(fsUncertain)).toBe(6);

    expect(cloudWriteFailed).toMatchObject({
      code: "CLOUD_WRITE_FAILED",
      retryable: false,
      outcome: "unknown",
      known: {
        reference: sandboxRef,
        recovery: cloudWriteRef,
      },
    });
    expect(managementExitCode(cloudWriteFailed)).toBe(6);
  });

  test("preserves CliError retryable semantics", () => {
    const cliRejected = describeError(
      new CliError("RATE_LIMIT", "slow down", undefined, undefined, "rejected", undefined, true),
    );

    const cliPartial = describeError(
      new CliError("UNAVAILABLE", "partial", undefined, undefined, "partial", undefined, true),
    );

    const cliUnknown = describeError(
      new CliError("UNAVAILABLE", "unknown", undefined, undefined, "unknown", undefined, true),
    );

    expect(cliRejected).toMatchObject({ code: "RATE_LIMIT", retryable: true, outcome: "rejected" });
    expect(managementExitCode(cliRejected)).toBe(7);

    expect(cliPartial).toMatchObject({ code: "UNAVAILABLE", retryable: false, outcome: "partial" });
    expect(managementExitCode(cliPartial)).toBe(8);

    expect(cliUnknown).toMatchObject({ code: "UNAVAILABLE", retryable: false, outcome: "unknown" });
    expect(managementExitCode(cliUnknown)).toBe(6);
  });
});
