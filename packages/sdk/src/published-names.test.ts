import { expect, test } from "bun:test";
import {
  BeachsideError,
  FilesystemError,
  NoExitCodeError,
  NonzeroExitError,
  OutcomeUnknownError,
  SandboxCleanupError,
  SandboxCredentialRevocationError,
  SetupFailedError,
  UnsupportedFeatureError,
  WaitAbortedError,
} from "../dist/index.js";
import {
  BuiltInTracer,
  GitHubOidcTokenProvider,
  StateClient,
  StateClientError,
} from "../dist/reporting.js";

const reference = {
  version: 2 as const,
  mode: "direct" as const,
  provider: "test",
  kind: "exec" as const,
  scope: { authority: { kind: "account", id: "one" }, partition: {} },
  operationId: "op",
  submissionId: "sub",
  invocationKey: "key",
};

test("published constructors keep their public names", () => {
  expect(BeachsideError.name).toBe("BeachsideError");
  expect(UnsupportedFeatureError.name).toBe("UnsupportedFeatureError");
  expect(OutcomeUnknownError.name).toBe("OutcomeUnknownError");
  expect(WaitAbortedError.name).toBe("WaitAbortedError");
  expect(NonzeroExitError.name).toBe("NonzeroExitError");
  expect(NoExitCodeError.name).toBe("NoExitCodeError");
  expect(FilesystemError.name).toBe("FilesystemError");
  expect(SandboxCleanupError.name).toBe("SandboxCleanupError");
  expect(SetupFailedError.name).toBe("SetupFailedError");
  expect(SandboxCredentialRevocationError.name).toBe("SandboxCredentialRevocationError");
  expect(StateClientError.name).toBe("StateClientError");
  expect(StateClient.name).toBe("StateClient");
  expect(GitHubOidcTokenProvider.name).toBe("GitHubOidcTokenProvider");
  expect(BuiltInTracer.name).toBe("BuiltInTracer");

  const aborted = new WaitAbortedError(reference, "stopped");

  expect(aborted.name).toBe("AbortError");
  expect(aborted.constructor.name).toBe("WaitAbortedError");

  const cloud = new StateClientError("UNAVAILABLE", "down");

  expect(cloud.name).toBe("StateClientError");
  expect(cloud.constructor.name).toBe("StateClientError");
});
