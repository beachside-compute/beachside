import { describe, expect, test } from "bun:test";
import { defineAdapter, type OperationOutcome } from "@beachside/adapter";
import type { SafeError } from "@beachside/adapter/portable";
import { z } from "zod";
import {
  Beachside,
  BeachsideError,
  FilesystemError,
  Image,
  NoExitCodeError,
  NonzeroExitError,
  OutcomeUnknownError,
  SandboxCleanupError,
  SandboxCredentialRevocationError,
  SetupFailedError,
  UnsupportedFeatureError,
  WaitAbortedError,
} from "./index";
import { execOutput } from "./resource";

const TRANSIENT_CODES = ["UNAVAILABLE", "RATE_LIMIT", "TIMEOUT", "CAPACITY"] as const;

const PERMANENT_CODES = [
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "CONFLICT",
  "NOT_FOUND",
  "UNSUPPORTED",
  "CLIENT_CLOSED",
  "INTERNAL",
  "INVOCATION_EXPIRED",
  "OUTPUT_CAPACITY",
  "OUTCOME_UNKNOWN",
  "CLOUD_WRITE_FAILED",
  "SOURCE_RESTART_FAILED",
  "REFERENCE_SAVE_FAILED",
  "SETUP_FAILED",
  "NONZERO_EXIT",
  "EXIT_STATUS_UNKNOWN",
  "WAIT_ABORTED",
  "SANDBOX_CLEANUP_FAILED",
  "CREDENTIAL_REVOCATION_FAILED",
] as const;

const ALL_EFFECTS: readonly SafeError["effect"][] = [
  "none",
  "possible",
  "applied",
  "partial",
  "unknown",
];

const NON_NONE_EFFECTS: readonly SafeError["effect"][] = [
  "possible",
  "applied",
  "partial",
  "unknown",
];

const scope = { authority: { kind: "account", id: "one" }, partition: {} };

const reference = {
  version: 2 as const,
  mode: "direct" as const,
  provider: "fixture",
  kind: "exec" as const,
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

const unknownOutcome: OperationOutcome = {
  kind: "destroy",
  status: "unknown",
  retainedVolumes: [],
};

describe("BeachsideError.retryable", () => {
  test.each(TRANSIENT_CODES)("is true for transient %s with default or 'none' effect", (code) => {
    const implicit = new BeachsideError(code, "try again");
    const explicit = new BeachsideError(code, "try again", "none");

    expect(implicit.retryable).toBe(true);
    expect(explicit.retryable).toBe(true);
  });

  test("is false for every transient code when effect is not 'none'", () => {
    for (const code of TRANSIENT_CODES) {
      for (const effect of NON_NONE_EFFECTS) {
        const error = new BeachsideError(code, "may have happened", effect);

        expect(error.retryable).toBe(false);
      }
    }
  });

  test("is false for every transient code when outcome.status is 'partial'", () => {
    for (const code of TRANSIENT_CODES) {
      const error = new BeachsideError(code, "partially completed", "none", partialOutcome);

      expect(error.retryable).toBe(false);
    }
  });

  test("stays true for transient code with effect 'none' when outcome is not partial", () => {
    for (const code of TRANSIENT_CODES) {
      const error = new BeachsideError(code, "no effect", "none", unknownOutcome);

      expect(error.retryable).toBe(true);
    }
  });

  test("is false for every permanent or non-transient code across all effects", () => {
    for (const code of PERMANENT_CODES) {
      for (const effect of ALL_EFFECTS) {
        const error = new BeachsideError(code, "failed", effect);

        expect(error.retryable).toBe(false);
      }
    }
  });

  test("CLOUD_WRITE_FAILED is never retryable and preserves applied effect and sandbox reference", () => {
    const sandboxRef = {
      version: 1 as const,
      kind: "sandbox" as const,
      provider: "fixture",
      scope,
      nativeId: "sb-1",
      ownership: "verified-created" as const,
    };

    const recoveryWithSandbox = {
      ...reference,
      kind: "create" as const,
      sandboxId: "sb-1",
      sandboxReference: sandboxRef,
    };

    const error = new BeachsideError(
      "CLOUD_WRITE_FAILED",
      "created on provider but Beachside Cloud write failed",
      "applied",
      undefined,
      recoveryWithSandbox,
    );

    expect(error.code).toBe("CLOUD_WRITE_FAILED");
    expect(error.effect).toBe("applied");
    expect(error.retryable).toBe(false);
    expect(error.reference).toEqual(recoveryWithSandbox);
  });
});

describe("BeachsideError subclasses", () => {
  test("UnsupportedFeatureError is never retryable", () => {
    const error = new UnsupportedFeatureError("snapshots", ["adapter lacks snapshots"]);

    expect(error.retryable).toBe(false);
  });

  test("OutcomeUnknownError is never retryable", () => {
    expect(new OutcomeUnknownError(reference).retryable).toBe(false);
    expect(new OutcomeUnknownError(reference, "unknown", partialOutcome).retryable).toBe(false);
  });

  test("WaitAbortedError is never retryable with or without confirmed compute destruction", () => {
    const possible = new WaitAbortedError(reference, new Error("aborted"));

    const applied = new WaitAbortedError(reference, new Error("aborted"), undefined, {
      computeStopped: true,
      retainedResources: [],
    });

    expect(possible.effect).toBe("possible");
    expect(possible.retryable).toBe(false);
    expect(applied.effect).toBe("applied");
    expect(applied.retryable).toBe(false);
  });

  test("NonzeroExitError and NoExitCodeError are never retryable", () => {
    const failed = execOutput(1, new Uint8Array(), new Uint8Array(), false);
    const missing = execOutput(null, new Uint8Array(), new Uint8Array(), false);

    expect(new NonzeroExitError(failed).retryable).toBe(false);
    expect(new NoExitCodeError(missing).retryable).toBe(false);
  });

  test("SetupFailedError is never retryable", () => {
    const error = new SetupFailedError(
      "setup",
      { index: 0, total: 1, name: "install" },
      { exitCode: 1, stdoutTail: "", stderrTail: "boom", reason: "exited 1" },
    );

    expect(error.effect).toBe("applied");
    expect(error.retryable).toBe(false);
  });

  test("FilesystemError derives retryable from code and details.effect", () => {
    for (const code of TRANSIENT_CODES) {
      expect(
        new FilesystemError(code, "transient read", {
          source: "/tmp/a",
          effect: "none",
        }).retryable,
      ).toBe(true);

      for (const effect of NON_NONE_EFFECTS) {
        expect(
          new FilesystemError(code, "uncertain write", {
            destination: "/tmp/a",
            effect,
          }).retryable,
        ).toBe(false);
      }
    }

    for (const code of ["NOT_FOUND", "FORBIDDEN", "INVALID_ARGUMENT", "INTERNAL"] as const) {
      expect(
        new FilesystemError(code, "permanent fs error", {
          source: "/tmp/a",
          effect: "none",
        }).retryable,
      ).toBe(false);
    }
  });

  test("SandboxCleanupError is never retryable even when wrapping a retryable failure", async () => {
    const adapter = defineAdapter({
      name: "example.error-retryable",
      config: z.strictObject({}),
      credentials: z.strictObject({}),
      async connect() {
        return {
          scope,
          supports: { images: ["prepared"], network: ["blocked"] },
          async create() {
            return { id: "sb-1", state: "running" as const };
          },
          async destroy() {
            return { computeStopped: true as const, retainedResources: [] };
          },
        };
      },
    });

    const client = await Beachside.connect({ adapter, config: {}, credentials: {} });

    try {
      const sandbox = await client.sandboxes.create({ environment: Image.prepared("fixture") });
      const transientCause = new BeachsideError("UNAVAILABLE", "provider busy", "none");
      const possibleCause = new BeachsideError("TIMEOUT", "lost contact", "possible");

      const withTransient = new SandboxCleanupError(
        sandbox,
        { status: "completed", value: "ok" },
        transientCause,
      );

      const withPossible = new SandboxCleanupError(
        sandbox,
        { status: "failed", error: new Error("work failed") },
        possibleCause,
      );

      expect(transientCause.retryable).toBe(true);
      expect(withTransient.effect).toBe("none");
      expect(withTransient.retryable).toBe(false);
      expect(withPossible.effect).toBe("possible");
      expect(withPossible.retryable).toBe(false);
    } finally {
      await client.close();
    }
  });

  test("SandboxCredentialRevocationError is never retryable", () => {
    const revocationError = new BeachsideError("UNAVAILABLE", "broker busy", "none");
    const destroyError = new BeachsideError("TIMEOUT", "destroy timed out", "none");

    const withoutDestroyOutcome = new SandboxCredentialRevocationError(
      revocationError,
      "sb-1",
      null,
      undefined,
      destroyError,
      reference,
    );

    const withDestroyOutcome = new SandboxCredentialRevocationError(
      revocationError,
      "sb-1",
      null,
      { computeStopped: true, retainedResources: [] },
      undefined,
      reference,
    );

    expect(revocationError.retryable).toBe(true);
    expect(withoutDestroyOutcome.retryable).toBe(false);
    expect(withDestroyOutcome.retryable).toBe(false);
  });
});
