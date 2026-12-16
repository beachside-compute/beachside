import type { CredentialBrokerError } from "@beachside/credential-client";
import { CliError } from "./output";

export function workflowError(reason: number | CredentialBrokerError["code"]) {
  if (reason === "WAIT_ABORTED") return new CliError("INTERRUPTED", "Interrupted");

  if (reason === 429 || reason === "RATE_LIMIT")
    return new CliError(
      "RATE_LIMIT",
      "Workflow requests are rate limited",
      "wait before inspecting workflow trust again",
    );

  if (reason === 404 || reason === "NOT_FOUND")
    return new CliError(
      "NOT_FOUND",
      "Workflow settings or a required connection were not found",
      "check the selected org, broker and connection IDs",
    );

  if (reason === 412)
    return new CliError(
      "CONFLICT",
      "Workflow trust or repository metadata changed during the request",
      "inspect the current rules and preview again",
    );
}
