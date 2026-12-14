import {
  AdapterError,
  type ExecValue,
  type NativeProcess,
  type NativeProcessExit,
  type ProcessStartContext,
  type ProcessStartInput,
  type ReadContext,
} from "@beachside/adapter";
import { withSandboxEnv } from "./env";
import { awaitJob, jobDirectory, launchJob, terminateJob } from "./job";
import type { BoxdNativeClient, CallContext } from "./transport";

/** Throws before any guest command for a request boxd processes cannot serve. */
export function checkProcess(input: ProcessStartInput, ctx: ProcessStartContext): void {
  if (input.output?.format === "bytes" && !ctx.onOutputBytes)
    throw new AdapterError("INVALID_ARGUMENT", "Byte process output requires a byte consumer");

  if (input.terminal)
    throw new AdapterError("UNSUPPORTED", "boxd processes do not allocate a terminal");

  if (input.stdin === "pipe")
    throw new AdapterError("UNSUPPORTED", "boxd processes take no incremental stdin");

  if (ctx.signal.aborted) throw new AdapterError("UNAVAILABLE", "Process setup stopped");
}

/**
 * One native `Exec` call per process, which sends output frames as the command writes them.
 *
 * `independent` processes run in their own session (see `job.ts`): the call only observes them, so
 * detach drops it and terminate signals the process group. Otherwise the call is the process:
 * cancelling it ends the command, so terminate cancels it and an explicit detach is refused.
 */
export async function startBoxdProcess(
  native: BoxdNativeClient,
  input: ProcessStartInput,
  ctx: ProcessStartContext,
  independent: boolean,
  /** Runs one short guest control command on the running machine and returns its exit code. */
  control: (command: string[], ctx: ReadContext) => Promise<number>,
): Promise<NativeProcess> {
  const binaryOutput = input.output?.format === "bytes";
  const onOutputBytes = ctx.onOutputBytes;

  const local = new AbortController();

  const decoders = {
    stdout: new TextDecoder("utf-8", { fatal: true }),
    stderr: new TextDecoder("utf-8", { fatal: true }),
  };

  let observing = true;
  let outputFailure: AdapterError | undefined;

  const call: CallContext = {
    signal: local.signal,
    // Bounds token exchange only; the streaming call itself has no deadline.
    deadline: ctx.deadline,
    cancelOnAbort: true,
    // Only the bounded capture is collected; streamed output is never buffered.
    maxBytes: input.capture?.maxBytes ?? 0,
    truncated: false,
    output: { stdout: [], stderr: [] },
    onOutput(stream, bytes) {
      if (!observing) return;

      try {
        if (binaryOutput) onOutputBytes!({ stream, bytes: Uint8Array.from(bytes) });
        else {
          const text = decoders[stream].decode(bytes, { stream: true });

          if (text) ctx.onOutput({ stream, text });
        }
      } catch (error) {
        observing = false;
        outputFailure =
          error instanceof AdapterError
            ? error
            : new AdapterError("UNAVAILABLE", "Process output observation failed");
      }
    },
  };

  let confirmedExit: NativeProcessExit | undefined;

  const argv =
    input.command.kind === "argv" ? input.command.argv : ["/bin/sh", "-c", input.command.script];

  const directory = independent ? jobDirectory() : undefined;

  const finished = native
    .run(call, () =>
      native.machines.exec(input.sandbox.id, {
        command: withSandboxEnv(directory ? launchJob(directory, argv) : argv, input.env),
        cwd: input.cwd,
        env: input.env,
        encoding: "buffer",
      }),
    )
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      if (call.confirmedExit === undefined)
        throw new AdapterError("UNAVAILABLE", "boxd command exit was not confirmed");
      confirmedExit = { exitCode: call.confirmedExit };

      return confirmedExit;
    });

  void finished.catch(() => undefined);

  const outputDone = finished.then(() => {
    if (outputFailure) throw outputFailure;

    if (!binaryOutput && observing)
      for (const stream of ["stdout", "stderr"] as const) {
        const text = decoders[stream].decode();

        if (text) ctx.onOutput({ stream, text });
      }
  });

  void outputDone.catch(() => undefined);

  const capture: Promise<ExecValue> | undefined = input.capture
    ? finished.then((exit) => ({
        exitCode: exit.exitCode,
        stdout: Uint8Array.from(Buffer.concat(call.output!.stdout)),
        stderr: Uint8Array.from(Buffer.concat(call.output!.stderr)),
        truncated: call.truncated === true,
      }))
    : undefined;

  void capture?.catch(() => undefined);

  // Until the command runs in its own session, dropping the call could still end it.
  if (directory) {
    const started = control(awaitJob(directory), ctx).then((code) => code === 0);

    const settled = finished.then(
      () => true,
      () => true,
    );

    if (!(await Promise.race([started, settled]).catch(() => false)) && !confirmedExit) {
      local.abort();
      throw new AdapterError("UNAVAILABLE", "boxd process start was not confirmed");
    }
  }

  return {
    get confirmedExit() {
      return confirmedExit;
    },
    get detachProblem() {
      return directory || confirmedExit || local.signal.aborted
        ? undefined
        : new AdapterError(
            "UNSUPPORTED",
            "This boxd image ends a command's processes when its connection closes, so the process cannot be detached; use boxd's default image or one that runs systemd",
          );
    },
    outputDone,
    capture,
    wait: () => finished,
    async terminate(call) {
      if (confirmedExit) return { status: "not-found" as const };

      if (directory)
        return {
          status:
            (await control(terminateJob(directory), call)) === 0
              ? ("requested" as const)
              : ("not-found" as const),
        };

      local.abort();

      return { status: "requested" as const };
    },
    async detachOutput() {
      observing = false;
    },
    async detach() {
      observing = false;

      // Without its own session the command ends with the call, so there only observation stops.
      if (directory) local.abort();
    },
  };
}
