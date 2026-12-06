import { AdapterError, type AdapterErrorCode } from "@beachside/adapter";
import {
  AbortError,
  ClientError,
  RenderError,
  SandboxDownloadTooLargeError,
  SandboxEndedError,
  SandboxGroupSuspendedError,
  SandboxImageInUseError,
  SandboxImageNotFoundError,
  SandboxImageNotReadyError,
  SandboxNotFoundError,
  SandboxPortLimitExceededError,
  SandboxPortNotExposedError,
  SandboxSnapshotNotFoundError,
  SandboxSnapshotNotReadyError,
  SandboxSnapshotPlanMismatchError,
  ServerError,
  TimeoutError,
} from "@renderinc/sdk";

export type MappedError = {
  error: AdapterError;
  /** True only when the provider definitely refused the request before applying any mutation. */
  refusedBeforeEffect: boolean;
};

function statusToCode(status: number): AdapterErrorCode {
  if (status === 400 || status === 422) return "INVALID_ARGUMENT";

  if (status === 401) return "UNAUTHENTICATED";

  if (status === 403) return "FORBIDDEN";

  if (status === 404) return "NOT_FOUND";

  if (status === 409) return "CONFLICT";

  if (status === 429) return "RATE_LIMIT";

  if (status === 408 || status === 504) return "TIMEOUT";

  return "UNAVAILABLE";
}

function refusedStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Catch boundaries deliver arbitrary thrown values.
export function mapRenderError(error: unknown, fallbackMessage: string): MappedError {
  if (error instanceof AdapterError) {
    return {
      error,
      refusedBeforeEffect:
        error.code === "INVALID_ARGUMENT" ||
        error.code === "UNSUPPORTED" ||
        error.code === "UNAUTHENTICATED" ||
        error.code === "FORBIDDEN" ||
        error.code === "NOT_FOUND" ||
        error.code === "CONFLICT" ||
        error.code === "RATE_LIMIT",
    };
  }

  if (
    error instanceof SandboxNotFoundError ||
    error instanceof SandboxSnapshotNotFoundError ||
    error instanceof SandboxImageNotFoundError ||
    error instanceof SandboxPortNotExposedError
  ) {
    return {
      error: new AdapterError("NOT_FOUND", error.message),
      refusedBeforeEffect: true,
    };
  }

  if (
    error instanceof SandboxEndedError ||
    error instanceof SandboxSnapshotNotReadyError ||
    error instanceof SandboxImageNotReadyError ||
    error instanceof SandboxImageInUseError ||
    error instanceof SandboxGroupSuspendedError
  ) {
    return {
      error: new AdapterError("CONFLICT", error.message),
      refusedBeforeEffect: true,
    };
  }

  if (error instanceof SandboxSnapshotPlanMismatchError) {
    return {
      error: new AdapterError("INVALID_ARGUMENT", error.message),
      refusedBeforeEffect: true,
    };
  }

  if (
    error instanceof SandboxPortLimitExceededError ||
    error instanceof SandboxDownloadTooLargeError
  ) {
    return {
      error: new AdapterError("CAPACITY", error.message),
      refusedBeforeEffect: true,
    };
  }

  if (error instanceof ClientError) {
    return {
      error: new AdapterError(statusToCode(error.statusCode), error.message),
      refusedBeforeEffect: refusedStatus(error.statusCode),
    };
  }

  if (error instanceof ServerError) {
    return {
      error: new AdapterError(statusToCode(error.statusCode), error.message),
      refusedBeforeEffect: false,
    };
  }

  if (error instanceof TimeoutError || error instanceof AbortError) {
    return {
      error: new AdapterError("TIMEOUT", error.message || fallbackMessage),
      refusedBeforeEffect: false,
    };
  }

  if (error instanceof DOMException && error.name === "AbortError") {
    return {
      error: new AdapterError("TIMEOUT", fallbackMessage),
      refusedBeforeEffect: false,
    };
  }

  if (error instanceof RenderError) {
    return {
      error: new AdapterError("UNAVAILABLE", error.message || fallbackMessage),
      refusedBeforeEffect: false,
    };
  }

  return {
    error: new AdapterError("UNAVAILABLE", fallbackMessage),
    refusedBeforeEffect: false,
  };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Catch boundaries deliver arbitrary thrown values.
export function isNotFoundError(error: unknown): boolean {
  return (
    error instanceof SandboxNotFoundError ||
    error instanceof SandboxSnapshotNotFoundError ||
    error instanceof SandboxImageNotFoundError ||
    error instanceof SandboxPortNotExposedError ||
    (error instanceof ClientError && error.statusCode === 404)
  );
}
