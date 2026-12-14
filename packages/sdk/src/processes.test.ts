import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { z } from "zod";
import {
  AdapterError,
  defineAdapter,
  sandboxReference,
  unknownSandboxFacts,
  type NativeProcess,
  type Sandbox,
  type ProcessStartContext,
} from "@beachside/adapter";
import { Beachside, Image, diagnosticContext, type StartProcessInput } from "./index";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;

  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });

  return { promise, resolve, reject };
}

async function fixture(
  options: {
    early?: string;
    late?: boolean;
    unsupported?: boolean;
    noncooperative?: boolean;
    verified?: boolean;
    interactive?: boolean;
    binary?: boolean;
    capture?: boolean;
    extensions?: boolean;
    execMaxOutputBytes?: number;
  } = {},
) {
  const exit = deferred<{ exitCode: number }>();
  const outputEnd = deferred<void>();
  const capture = deferred<import("@beachside/adapter").ExecValue>();
  const writes: Uint8Array[] = [];
  let writeGate: Promise<void> | undefined;
  let closeGate: Promise<void> | undefined;
  let outputDetaches = 0;
  let closes = 0;
  const start = deferred<NativeProcess>();
  let ctx!: ProcessStartContext;
  let starts = 0;
  let detaches = 0;
  let parks = 0;
  let reopens = 0;
  let signals = 0;
  const sizes: { columns: number; rows: number }[] = [];
  let confirmedExit: { exitCode: number } | undefined;
  let creates = 0;

  const scope = { authority: { kind: "fixture", id: "one" }, partition: {} };

  const reference = (id: string) =>
    sandboxReference("stream.fixture", scope, id, { operation: id, submission: id });

  const native: NativeProcess = {
    get confirmedExit() {
      return confirmedExit;
    },
    wait: () => exit.promise,
    detach: async () => {
      detaches++;

      if (options.noncooperative) await new Promise(() => {});
    },
  };

  const refuseDetach = (message: string) => {
    Object.assign(native, { detachProblem: new AdapterError("UNSUPPORTED", message) });
  };

  if (options.interactive)
    Object.assign(native, {
      outputDone: outputEnd.promise,
      capture: options.capture ? capture.promise : undefined,
      detachOutput: async () => {
        outputDetaches++;
      },
      write: async (bytes: Uint8Array) => {
        writes.push(bytes);
        await writeGate;
      },
      closeStdin: async () => {
        closes++;
        await closeGate;
      },
      status: async () => ({ state: "running" as const, observedAt: new Date().toISOString() }),
      terminate: async () => ({ status: "requested" as const }),
    });

  if (options.extensions)
    Object.assign(native, {
      reference: { tag: "random-selector" },
      disconnect: async () => {
        parks++;
      },
      signal: async () => {
        signals++;

        return { status: "requested" as const };
      },
      resize: async (size: { columns: number; rows: number }) => {
        sizes.push(size);
      },
    });

  const adapter = defineAdapter({
    name: "stream.fixture",
    config: z.object({}),
    credentials: z.object({}),
    async connect() {
      return {
        scope,
        supports: {
          images: ["prepared"],
          network: ["blocked"],
          exec:
            options.execMaxOutputBytes === undefined
              ? undefined
              : {
                  commands: ["argv", "shell"],
                  maxOutputBytes: options.execMaxOutputBytes,
                },
        },
        create: async () => {
          const id = ++creates === 1 ? "one" : "two";

          const sandbox: Sandbox = { id, state: "running" };

          if (options.verified) sandbox.reference = reference(id);

          return sandbox;
        },
        reopen: async (ref) => ({
          ...unknownSandboxFacts(),
          reference: ref,
          nativeState: "running",
          state: "running",
          observedAt: new Date().toISOString(),
        }),
        destroy: async () => ({ computeStopped: true, retainedResources: [] }),
        processes: options.unsupported
          ? undefined
          : {
              supports: options.interactive
                ? {
                    sustainedOutput: true as const,
                    signals: options.extensions ? (["SIGTERM", "SIGKILL"] as const) : undefined,
                    terminal: options.extensions ? (true as const) : undefined,
                    reopen: options.extensions ? (true as const) : undefined,
                    binaryOutput:
                      options.binary || options.extensions ? (true as const) : undefined,
                    stdin: "bytes" as const,
                    status: true as const,
                    execCapture: options.capture ? ("bytes" as const) : undefined,
                  }
                : undefined,
              reopen: options.extensions
                ? async (_input, context) => {
                    reopens++;
                    ctx = context;

                    return native;
                  }
                : undefined,
              async start(_input, context) {
                starts++;
                ctx = context;

                if (options.early) context.onOutput({ stream: "stdout", text: options.early });

                return options.late ? start.promise : native;
              },
            },
      };
    },
  });

  const client = await Beachside.connect({ adapter, config: {}, credentials: {} });
  const box = await client.sandboxes.create({ environment: Image.prepared("one") });

  return {
    client,
    box,
    get parks() {
      return parks;
    },
    get reopens() {
      return reopens;
    },
    get signals() {
      return signals;
    },
    sizes,
    exit,
    outputEnd,
    capture,
    writes,
    setWriteGate(gate?: Promise<void>) {
      writeGate = gate;
    },
    setCloseGate(gate?: Promise<void>) {
      closeGate = gate;
    },
    get outputDetaches() {
      return outputDetaches;
    },
    get closes() {
      return closes;
    },
    start,
    native,
    get ctx() {
      return ctx;
    },
    get starts() {
      return starts;
    },
    refuseDetach,
    get detaches() {
      return detaches;
    },
    confirm(code: number) {
      confirmedExit = { exitCode: code };
    },
  };
}

const input = { command: { kind: "argv" as const, argv: ["job"] } };

test("runtime-cast process start input rejects finite stdin before native process start", async () => {
  const f = await fixture();

  // SAFETY: Deliberately bypass the public type to verify runtime rejection before native start.
  await expect(
    f.box.processes.start({ ...input, stdin: Uint8Array.of(1) } as never),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(f.starts).toBe(0);
  await f.client.close();
});

test("early text, separate streams, live delivery, ordinary nonzero and historical completeness", async () => {
  const f = await fixture({ early: "early" });
  const p = await f.box.processes.start(input);
  const out = p.output()[Symbol.asyncIterator]();
  expect(await out.next()).toMatchObject({ value: { stream: "stdout", text: "early" } });
  f.ctx.onOutput({ stream: "stderr", text: "error" });
  expect(await out.next()).toMatchObject({ value: { stream: "stderr", text: "error" } });
  expect(() => p.output()).toThrow();
  f.exit.resolve({ exitCode: 7 });
  const before = await p.wait();
  expect(before).toEqual({ exitCode: 7, outputComplete: false });
  expect(await out.next()).toMatchObject({ done: true });
  expect(await p.wait()).toEqual({ exitCode: 7, outputComplete: true });
  expect(before.outputComplete).toBe(false);
  await p.detach();
  expect(await p.wait()).toEqual({ exitCode: 7, outputComplete: true });
  expect(f.starts).toBe(1);
  await f.client.close();
});

test("wait abort affects only one waiter; start signal no longer controls established observation", async () => {
  const f = await fixture();
  const setup = new AbortController();
  const p = await f.box.processes.start(input, { signal: setup.signal });
  setup.abort();
  const cancel = new AbortController();
  const a = p.wait({ signal: cancel.signal });
  const b = p.wait();
  cancel.abort();
  await expect(a).rejects.toMatchObject({ code: "WAIT_ABORTED" });
  expect(f.detaches).toBe(0);
  f.exit.resolve({ exitCode: 0 });
  expect(await b).toMatchObject({ exitCode: 0 });
  await f.client.close();
});

test("a refused detach changes nothing, and local cleanup still releases the process", async () => {
  const f = await fixture();
  f.refuseDetach("The process cannot outlive its handle");
  const p = await f.box.processes.start(input);

  expect(await p.detach().catch((error) => error)).toMatchObject({
    code: "UNSUPPORTED",
    message: "The process cannot outlive its handle",
    effect: "none",
  });
  expect(f.detaches).toBe(0);
  await p.output()[Symbol.asyncIterator]().return!();
  expect(f.detaches).toBe(1);
  await p.detach();
  await f.client.close();
});

test.each(["detach", "close", "break", "abort"])(
  "prompt local %s with noncooperative cleanup and no exit",
  async (mode) => {
    const f = await fixture({ noncooperative: true });
    const p = await f.box.processes.start(input);
    const cancel = new AbortController();
    const out = p.output({ signal: cancel.signal })[Symbol.asyncIterator]();
    const reading = out.next().catch((error) => ({ error }));
    const waiting = p.wait().catch((error) => error);

    if (mode === "abort") cancel.abort();

    if (mode === "close") await f.client.close();

    if (mode === "break") await out.return!();

    if (mode === "detach") await p.detach();

    if (mode === "abort") expect(await reading).toMatchObject({ error: { code: "WAIT_ABORTED" } });
    else expect(await reading).toMatchObject({ done: true });
    expect(await waiting).toMatchObject({
      code: mode === "abort" ? "WAIT_ABORTED" : "UNAVAILABLE",
    });
    await p.detach();
    expect(f.detaches).toBe(1);
    await f.client.close();
  },
);

test.each(["bytes", "chunks", "oversized", "cumulative"])(
  "bounded %s admission delivers prefix then failure",
  async (mode) => {
    const f = await fixture();

    const p = await f.box.processes.start({
      ...input,
      maxOutputBytes: mode === "cumulative" ? 3 : 1_048_576,
    });

    const out = p.output()[Symbol.asyncIterator]();
    f.ctx.onOutput({ stream: "stdout", text: "a" });

    if (mode === "cumulative") {
      expect((await out.next()).value?.text).toBe("a");
      f.ctx.onOutput({ stream: "stdout", text: "bb" });
      await out.next();
    }

    if (mode === "bytes") f.ctx.onOutput({ stream: "stdout", text: "b".repeat(65_535) });

    if (mode === "chunks")
      for (let i = 1; i < 256; i++) f.ctx.onOutput({ stream: "stderr", text: "b" });
    expect(() =>
      f.ctx.onOutput({
        stream: "stdout",
        text: mode === "oversized" ? "x".repeat(1_048_577) : "c",
      }),
    ).toThrow();
    const admitted: string[] = [];
    await expect(
      (async () => {
        while (true) {
          const next = await out.next();

          if (next.done) return;
          admitted.push(next.value.text);
        }
      })(),
    ).rejects.toMatchObject({ code: "OUTPUT_CAPACITY" });

    if (mode !== "cumulative") expect(admitted.join("")).toStartWith("a");
    await expect(p.wait()).rejects.toMatchObject({ code: "OUTPUT_CAPACITY" });
    expect(f.detaches).toBe(1);
    await f.client.close();
  },
);

test("code-point chunk boundaries and confirmed exit survive callback/transport failure", async () => {
  const f = await fixture();
  const p = await f.box.processes.start(input);
  f.ctx.onOutput({ stream: "stdout", text: "😀".repeat(5000) });
  const out = p.output()[Symbol.asyncIterator]();
  const a = (await out.next()).value!;
  const b = (await out.next()).value!;
  expect(new TextEncoder().encode(a.text).length).toBe(16_384);
  expect(a.text + b.text).toBe("😀".repeat(5000));
  f.confirm(4);
  const waiting = p.wait();
  expect(() => f.ctx.onOutput({ stream: "stdout", text: "x".repeat(65_537) })).toThrow();
  f.exit.reject(
    Object.assign(new AdapterError("UNAVAILABLE", "decoder failed"), {
      confirmedExit: { exitCode: 4 },
    }),
  );
  expect(await waiting).toEqual({ exitCode: 4, outputComplete: false });
  await expect(out.next()).rejects.toMatchObject({ code: "OUTPUT_CAPACITY" });
  const failure = await out.next().catch((error) => error);
  expect(diagnosticContext(failure)).toMatchObject({
    operationState: "completed",
    effect: "applied",
    recoveryAvailable: false,
  });
  expect(JSON.stringify(diagnosticContext(failure))).not.toContain("😀");
  expect(await p.wait()).toEqual({ exitCode: 4, outputComplete: false });
  await f.client.close();
});

test("early overflow rejects start and disposes late native handle once", async () => {
  const f = await fixture({ late: true });
  const starting = f.box.processes.start({ ...input, maxOutputBytes: 1 });
  await Promise.resolve();
  await Promise.resolve();
  expect(() => f.ctx.onOutput({ stream: "stdout", text: "xx" })).toThrow();
  f.start.resolve(f.native);
  await expect(starting).rejects.toMatchObject({ code: "OUTPUT_CAPACITY", effect: "possible" });
  expect(f.detaches).toBe(1);
  expect(f.starts).toBe(1);
  await f.client.close();
});

test("abandoned setup disposes late handle; lost ack never replays", async () => {
  const f = await fixture({ late: true });
  const cancel = new AbortController();
  const starting = f.box.processes.start(input, { signal: cancel.signal });
  await Promise.resolve();
  await Promise.resolve();
  cancel.abort();
  await expect(starting).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  f.start.resolve(f.native);
  await Bun.sleep(0);
  expect(f.detaches).toBe(1);
  expect(f.starts).toBe(1);
  await f.client.close();
  const lost = await fixture({ late: true });
  const unknown = lost.box.processes.start(input);
  await Promise.resolve();
  await Promise.resolve();
  lost.start.reject(new Error("secret response"));
  await expect(unknown).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(lost.starts).toBe(1);
  await lost.client.close();
});

test.each(["deadline", "cwd", "env", "nul", "zero", "preabort", "unsupported"])(
  "invalid/unsupported %s dispatches zero starts",
  async (mode) => {
    const f = await fixture({ unsupported: mode === "unsupported" });
    const value: StartProcessInput = { ...input };

    if (mode === "deadline") value.deadlineSeconds = 1;

    if (mode === "cwd") value.cwd = "relative";

    if (mode === "env") value.env = { bad: "\0" };

    if (mode === "zero") value.maxOutputBytes = 0;

    if (mode === "nul") value.command = { kind: "shell", script: "\0" };
    await expect(
      f.box.processes.start(value, mode === "preabort" ? { signal: AbortSignal.abort() } : {}),
    ).rejects.toBeInstanceOf(Error);
    expect(f.starts).toBe(0);
    await f.client.close();
  },
);

test.each(["detach", "close", "return", "abort"])(
  "failure prefix discarded by subsequent %s",
  async (mode) => {
    const f = await fixture();
    const p = await f.box.processes.start({ ...input, maxOutputBytes: 1 });
    const signal = new AbortController();
    const out = p.output({ signal: signal.signal })[Symbol.asyncIterator]();
    f.ctx.onOutput({ stream: "stdout", text: "a" });
    expect(() => f.ctx.onOutput({ stream: "stderr", text: "b" })).toThrow();

    if (mode === "detach") await p.detach();

    if (mode === "close") await f.client.close();

    if (mode === "return") await out.return!();

    if (mode === "abort") signal.abort();
    await expect(out.next()).rejects.toMatchObject({
      code: mode === "abort" ? "WAIT_ABORTED" : "OUTPUT_CAPACITY",
    });
    expect(f.detaches).toBe(1);
    await f.client.close();
  },
);

test("abort between start call and dispatch is a proven no-effect cancellation", async () => {
  const f = await fixture();
  const cancel = new AbortController();
  const pending = f.box.processes.start(input, { signal: cancel.signal });
  cancel.abort();
  await expect(pending).rejects.toMatchObject({
    code: "WAIT_ABORTED",
    effect: "none",
    provider: "stream.fixture",
    sandboxId: "one",
  });
  expect(f.starts).toBe(0);
  await f.client.close();
});

test("setup deadline is 30 seconds and late handle cleanup is prompt", async () => {
  const f = await fixture({ late: true, noncooperative: true });
  const original = globalThis.setTimeout;
  let expire!: () => void;
  // SAFETY: Only intercept the declared setup timer; preserve its real timer handle for clearTimeout.
  globalThis.setTimeout = Object.assign(
    (handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 30_000) {
        expect(handler).toBeInstanceOf(Function);
        expire = () => {
          // oxlint-disable-next-line anti-slop/no-runtime-typeof -- TimerHandler is the platform's string/function union; invoke only its function branch.
          if (typeof handler === "function") handler();
        };

        return original(() => {}, 60_000);
      }

      return original(handler, ms, ...args);
    },
    original,
  );

  try {
    const pending = f.box.processes.start(input);
    await Promise.resolve();
    await Promise.resolve();
    expect(f.ctx.deadline - Date.now()).toBeGreaterThan(29_000);
    expire();
    await expect(pending).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
      provider: "stream.fixture",
      sandboxId: "one",
    });
    expect(f.ctx.signal.aborted).toBe(true);
    f.start.resolve(f.native);
    await Bun.sleep(0);
    expect(f.detaches).toBe(1);
    expect(f.starts).toBe(1);
  } finally {
    globalThis.setTimeout = original;
    await f.client.close();
  }
});

test("terminal output error releases caller abort listeners", async () => {
  const f = await fixture();
  const p = await f.box.processes.start(input);
  const cancel = new AbortController();
  const out = p.output({ signal: cancel.signal })[Symbol.asyncIterator]();
  expect(getEventListeners(cancel.signal, "abort")).toHaveLength(1);
  f.exit.reject(new AdapterError("UNAVAILABLE", "private transport error"));
  await expect(out.next()).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(getEventListeners(cancel.signal, "abort")).toHaveLength(0);
  await f.client.close();
});

test("late confirmed evidence enriches latched output failure without changing its code", async () => {
  const f = await fixture();
  const p = await f.box.processes.start({ ...input, maxOutputBytes: 1 });
  const out = p.output()[Symbol.asyncIterator]();
  f.ctx.onOutput({ stream: "stdout", text: "a" });
  expect(() => f.ctx.onOutput({ stream: "stderr", text: "b" })).toThrow();
  f.exit.reject(
    Object.assign(new AdapterError("UNAVAILABLE", "native late flush failure"), {
      confirmedExit: { exitCode: 9 },
    }),
  );
  await Bun.sleep(0);
  expect((await out.next()).value?.text).toBe("a");
  const error = await out.next().catch((error) => error);
  expect(error).toMatchObject({
    code: "OUTPUT_CAPACITY",
    confirmedExit: { exitCode: 9, outputComplete: false },
  });
  expect(diagnosticContext(error)).toMatchObject({
    operationState: "completed",
    effect: "applied",
    recoveryAvailable: false,
  });
  expect(await p.wait()).toEqual({ exitCode: 9, outputComplete: false });
  await f.client.close();
});

test("termination shares one request and caller abort leaves other waiters and output active", async () => {
  const f = await fixture();
  const result = deferred<{ status: "requested" }>();
  let calls = 0;
  f.native.terminate = async (ctx) => {
    calls++;
    expect(ctx.deadline - Date.now()).toBeGreaterThan(29_000);
    expect(ctx.signal.aborted).toBe(false);

    return result.promise;
  };

  const p = await f.box.processes.start(input);
  await expect(p.terminate({ signal: AbortSignal.abort() })).rejects.toMatchObject({
    code: "WAIT_ABORTED",
    effect: "none",
  });
  expect(calls).toBe(0);
  const cancel = new AbortController();
  const a = p.terminate({ signal: cancel.signal });
  const b = p.terminate();
  cancel.abort();
  await expect(a).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", effect: "possible" });
  expect(f.detaches).toBe(0);
  const out = p.output()[Symbol.asyncIterator]();
  f.ctx.onOutput({ stream: "stdout", text: "still observed" });
  expect((await out.next()).value?.text).toBe("still observed");
  result.resolve({ status: "requested" });
  const acknowledged = await b;

  expect(acknowledged).toEqual({ status: "requested" });
  acknowledged.status = "not-found"; // Caller mutation must not corrupt cached native evidence.
  expect(await p.terminate()).toEqual({ status: "requested" });
  await p.detach();
  expect(await p.terminate()).toEqual({ status: "requested" });
  f.confirm(-1);
  expect(await p.terminate()).toEqual({ status: "exited" });
  expect(await p.wait()).toEqual({ exitCode: -1, outputComplete: false });
  expect(calls).toBe(1);
  await f.client.close();
});

test.each(["detach", "close", "lost", "overflow", "unsupported", "exit"])(
  "termination %s rejects or returns exit without dispatch",
  async (mode) => {
    const f = await fixture();
    let calls = 0;

    if (mode !== "unsupported")
      f.native.terminate = async () => {
        calls++;

        return { status: "requested" };
      };

    const p = await f.box.processes.start({ ...input, maxOutputBytes: 1 });

    if (mode === "detach") await p.detach();

    if (mode === "close") await f.client.close();

    if (mode === "lost") {
      f.exit.reject(new Error("lost"));
      await Bun.sleep(0);
    }

    if (mode === "overflow")
      expect(() => f.ctx.onOutput({ stream: "stdout", text: "too much" })).toThrow();

    if (mode === "exit") {
      f.confirm(7);
      await p.detach();
    }

    if (mode === "exit") expect(await p.terminate()).toEqual({ status: "exited" });
    else {
      let code = "UNAVAILABLE";

      if (mode === "close") code = "CLIENT_CLOSED";

      if (mode === "unsupported") code = "UNSUPPORTED";
      await expect(p.terminate()).rejects.toMatchObject({ code, effect: "none" });
    }

    expect(calls).toBe(0);
    await f.client.close();
  },
);

test("termination caches absence without manufacturing exit", async () => {
  const f = await fixture();
  let calls = 0;
  f.native.terminate = async () => {
    calls++;

    return { status: "not-found" };
  };

  const p = await f.box.processes.start(input);
  expect(await p.terminate()).toEqual({ status: "not-found" });
  expect(await p.terminate()).toEqual({ status: "not-found" });
  await expect(p.wait({ signal: AbortSignal.abort() })).rejects.toMatchObject({
    code: "WAIT_ABORTED",
  });
  expect(calls).toBe(1);
  await f.client.close();
});

test.each(["lost", "malformed", "close"])(
  "termination caches %s uncertainty without redispatch or erasing exit",
  async (mode) => {
    const f = await fixture();
    const result = deferred<{ status: "requested" }>();
    let calls = 0;
    f.native.terminate = async () => {
      calls++;

      if (mode === "lost") throw new AdapterError("UNAVAILABLE", "private remote error");

      if (mode === "malformed") return JSON.parse('{"status":"killed"}');

      return result.promise;
    };

    const p = await f.box.processes.start(input);
    const request = p.terminate();

    if (mode === "close") await f.client.close();
    await expect(request).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", effect: "possible" });
    await expect(p.terminate()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    f.confirm(-1);
    expect(await p.terminate()).toEqual({ status: "exited" });
    expect(await p.wait()).toMatchObject({ exitCode: -1 });
    expect(calls).toBe(1);
    await f.client.close();
  },
);

test("shared termination deadline releases noncooperative IO and never retries", async () => {
  const f = await fixture();
  let calls = 0;
  let requestSignal!: AbortSignal;
  f.native.terminate = async (ctx) => {
    calls++;
    requestSignal = ctx.signal;

    return new Promise(() => {});
  };

  const p = await f.box.processes.start(input);
  const original = globalThis.setTimeout;
  let expire!: () => void;
  globalThis.setTimeout = Object.assign(
    (handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 30_000) {
        expire = () => {
          // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Invoke only the function member of platform TimerHandler.
          if (typeof handler === "function") handler();
        };

        return original(() => {}, 60_000);
      }

      return original(handler, ms, ...args);
    },
    original,
  );

  try {
    const request = p.terminate();
    expire();
    await expect(request).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(requestSignal.aborted).toBe(true);
    await expect(p.terminate()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(calls).toBe(1);
    expect(f.detaches).toBe(0);
  } finally {
    globalThis.setTimeout = original;
    await f.client.close();
  }
});

test("confirmed exit with never-closing stream bounds drain by local observation abort", async () => {
  const f = await fixture();
  let calls = 0;
  f.native.terminate = async () => {
    calls++;

    return { status: "requested" };
  };

  const p = await f.box.processes.start(input);
  const observation = new AbortController();

  const drain = (async () => {
    for await (const chunk of p.output({ signal: observation.signal }))
      expect(chunk.text).toBe("early");
  })().catch((error) => error);

  f.confirm(0); // Native wait remains pending forever; output does not close.
  expect(await p.wait({ signal: observation.signal })).toMatchObject({ exitCode: 0 });
  expect(await p.terminate()).toEqual({ status: "exited" });
  observation.abort();
  expect(await drain).toMatchObject({ code: "WAIT_ABORTED" });
  await p.detach();
  expect(f.detaches).toBe(1);
  expect(calls).toBe(0);
  expect(await p.wait()).toEqual({ exitCode: 0, outputComplete: false });
  await f.client.close();
});

test("confirmed exit during termination is independent of pending request acknowledgement", async () => {
  const f = await fixture();
  const result = deferred<{ status: "requested" }>();
  let calls = 0;
  f.native.terminate = async () => {
    calls++;

    return result.promise;
  };

  const p = await f.box.processes.start(input);
  const request = p.terminate();
  f.confirm(-1);
  expect(await p.terminate()).toEqual({ status: "exited" });
  expect(await p.wait()).toMatchObject({ exitCode: -1 });
  result.resolve({ status: "requested" });
  expect(await request).toEqual({ status: "requested" });
  expect(calls).toBe(1);
  await f.client.close();
});

test.each(['{"signal":9}', '{"exitCode":null}'])(
  "adapter-only terminal evidence %s cannot fabricate an exit",
  async (value) => {
    const f = await fixture();
    const p = await f.box.processes.start(input);
    f.exit.resolve(JSON.parse(value));
    await expect(p.wait()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(p.terminate()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await f.client.close();
  },
);

test("same sandbox lifecycle submission fences old handles without detaching or signalling them", async () => {
  const f = await fixture();
  let calls = 0;
  f.native.terminate = async () => {
    calls++;

    return { status: "requested" };
  };

  const p = await f.box.processes.start(input);
  const older = await f.box.processes.start(input);

  await expect(f.box.destroy({ signal: AbortSignal.abort() })).rejects.toBeInstanceOf(Error);
  expect(await p.terminate()).toEqual({ status: "requested" });
  // A pre-aborted lifecycle call does not consume this handle's authority.
  expect(f.detaches).toBe(0);
  await f.box.destroy();
  await expect(older.terminate()).rejects.toMatchObject({ code: "UNAVAILABLE", effect: "none" });
  expect(await p.terminate()).toEqual({ status: "requested" });
  expect(f.detaches).toBe(0);
  expect(calls).toBe(1);
  f.confirm(0);
  expect(await p.terminate()).toEqual({ status: "exited" });
  await f.client.close();
});

test("same-client verified aliases share lifecycle fences without invalidating other sandboxes", async () => {
  const f = await fixture({ verified: true });
  let calls = 0;
  f.native.terminate = async () => {
    calls++;

    return { status: "requested" };
  };

  const alias = await f.client.sandboxes.get(f.box.reference!);
  const other = await f.client.sandboxes.create({ environment: Image.prepared("two") });
  const old = await f.box.processes.start(input);
  const oldContext = f.ctx;
  const cached = await f.box.processes.start(input);
  const unrelated = await other.processes.start(input);
  const output = old.output()[Symbol.asyncIterator]();
  expect(await cached.terminate()).toEqual({ status: "requested" });
  await alias.destroy();
  await expect(old.terminate()).rejects.toMatchObject({ code: "UNAVAILABLE", effect: "none" });
  expect(await cached.terminate()).toEqual({ status: "requested" });
  expect(await unrelated.terminate()).toEqual({ status: "requested" });
  oldContext.onOutput({ stream: "stdout", text: "still observing" });
  expect(await output.next()).toMatchObject({ value: { text: "still observing" } });
  // Lifecycle bookkeeping does not detach native observation.
  expect(f.detaches).toBe(0);
  const fresh = await f.box.processes.start(input);
  expect(await fresh.terminate()).toEqual({ status: "requested" });
  f.confirm(-1);
  expect(await old.terminate()).toEqual({ status: "exited" });
  expect(await old.wait()).toMatchObject({ exitCode: -1 });
  await output.return?.();
  expect(calls).toBe(3);
  await f.client.close();
});

test.each(["submitSuspend", "submitResume"] as const)(
  "%s fences same-client aliases before rejected submission and preserves observations/results",
  async (action) => {
    const f = await fixture({ verified: true });
    let calls = 0;
    f.native.terminate = async () => {
      calls++;

      return { status: "requested" };
    };

    try {
      const alias = await f.client.sandboxes.get(f.box.reference!);
      const other = await f.client.sandboxes.create({ environment: Image.prepared("two") });
      const old = await f.box.processes.start(input);
      const oldContext = f.ctx;
      const cached = await f.box.processes.start(input);
      const unrelated = await other.processes.start(input);
      const output = old.output()[Symbol.asyncIterator]();

      await expect(alias[action]({ signal: AbortSignal.abort() })).rejects.toBeInstanceOf(Error);
      expect(await cached.terminate()).toEqual({ status: "requested" });
      // This fixture has no lifecycle hook; submission still withdraws old local authority.
      await expect(alias[action]()).rejects.toMatchObject({ code: "UNSUPPORTED", effect: "none" });
      await expect(old.terminate()).rejects.toMatchObject({ code: "UNAVAILABLE", effect: "none" });
      expect(await cached.terminate()).toEqual({ status: "requested" });
      expect(await unrelated.terminate()).toEqual({ status: "requested" });
      oldContext.onOutput({ stream: "stdout", text: "still observing" });
      expect(await output.next()).toMatchObject({ value: { text: "still observing" } });
      expect(f.detaches).toBe(0);
      const fresh = await f.box.processes.start(input);
      expect(await fresh.terminate()).toEqual({ status: "requested" });
      f.confirm(-1);
      expect(await old.terminate()).toEqual({ status: "exited" });
      expect(await old.wait()).toMatchObject({ exitCode: -1 });
      await output.return?.();
      expect(calls).toBe(3);
    } finally {
      await f.client.close();
    }
  },
);

test("sustained output exceeds 32 MiB with bounded queue, independent final output and status", async () => {
  const f = await fixture({ interactive: true });
  const p = await f.box.processes.start({ ...input, output: { mode: "stream" } });
  const out = p.output()[Symbol.asyncIterator]();
  let bytes = 0;

  for (let i = 0; i < 2049; i++) {
    f.ctx.onOutput({ stream: i % 2 ? "stderr" : "stdout", text: "x".repeat(16_384) });
    bytes += (await out.next()).value!.text.length;
  }

  expect(bytes).toBeGreaterThan(32 * 1024 * 1024);
  expect(await p.status()).toMatchObject({ state: "running" });
  f.exit.resolve({ exitCode: 3 });
  expect(await p.wait()).toMatchObject({ exitCode: 3, outputComplete: false });
  f.ctx.onOutput({ stream: "stderr", text: "final" });
  expect((await out.next()).value!.text).toBe("final");
  f.outputEnd.resolve();
  expect((await out.next()).done).toBe(true);
  expect(await p.status()).toMatchObject({
    state: "exited",
    exit: { exitCode: 3, outputComplete: true },
  });
  await p.detach();
  await f.client.close();
});

test("sustained overflow preserves wait, stdin, status and termination", async () => {
  const f = await fixture({ interactive: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe", output: { mode: "stream" } });
  const out = p.output()[Symbol.asyncIterator]();
  expect(() => f.ctx.onOutput({ stream: "stdout", text: "x".repeat(65_537) })).toThrow();
  await expect(out.next()).rejects.toMatchObject({ code: "OUTPUT_CAPACITY" });
  expect(f.outputDetaches).toBe(1);
  expect(f.detaches).toBe(0);
  const waiting = p.wait();
  await p.write(Uint8Array.of(0, 255));
  expect(await p.status()).toMatchObject({ state: "running" });
  expect(await p.terminate()).toEqual({ status: "requested" });
  f.exit.resolve({ exitCode: 9 });
  expect(await waiting).toEqual({ exitCode: 9, outputComplete: false });
  await p.detach();
  expect(f.detaches).toBe(1);
  await f.client.close();
});

test("input is bounded, snapshotted and ordered; EOF waits for admitted writes", async () => {
  const f = await fixture({ interactive: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe" });
  const gate = deferred<void>();
  f.setWriteGate(gate.promise);
  const first = p.write("hello");
  const bytes = Uint8Array.of(0, 255, 128);
  const second = p.write(bytes);
  bytes.fill(42);
  const eof = p.closeStdin();
  await expect(p.write("late")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  await Bun.sleep(0);
  expect(f.writes).toHaveLength(1);
  expect(f.closes).toBe(0);
  gate.resolve();
  await Promise.all([first, second, eof]);
  expect([...f.writes[1]!]).toEqual([0, 255, 128]);
  expect(f.closes).toBe(1);
  await p.closeStdin();
  expect(f.closes).toBe(1);
  await p.detach();
  await f.client.close();
});

test("input rejects capacity locally and queued abort is effect-free", async () => {
  const f = await fixture({ interactive: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe" });
  await expect(p.write(new Uint8Array(65_537))).rejects.toMatchObject({ code: "INPUT_CAPACITY" });
  const gate = deferred<void>();
  f.setWriteGate(gate.promise);
  const writes = Array.from({ length: 4 }, () => p.write(new Uint8Array(65_536)));
  await expect(p.write("x")).rejects.toMatchObject({ code: "INPUT_CAPACITY" });
  gate.resolve();
  await Promise.all(writes);
  const gate2 = deferred<void>();
  f.setWriteGate(gate2.promise);
  const first = p.write("one");
  const cancel = new AbortController();
  const queued = p.write("two", { signal: cancel.signal });
  cancel.abort();
  await expect(queued).rejects.toMatchObject({ code: "WAIT_ABORTED", effect: "none" });
  gate2.resolve();
  await first;
  await p.closeStdin();
  expect(f.writes.map((b) => new TextDecoder().decode(b))).not.toContain("two");
  await p.detach();
  await f.client.close();
});

test("in-flight input abort poisons only input and never retries", async () => {
  const f = await fixture({ interactive: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe", output: { mode: "stream" } });
  f.setWriteGate(new Promise(() => {}));
  const cancel = new AbortController();
  const pending = p.write("request", { signal: cancel.signal });
  await Bun.sleep(0);
  cancel.abort();
  await expect(pending).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", effect: "possible" });
  await expect(p.write("retry")).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  await expect(p.closeStdin()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(f.writes).toHaveLength(1);
  expect(await p.status()).toMatchObject({ state: "running" });
  await p.detach();
  await f.client.close();
});

test("new modes fail before start on legacy adapters and incompatible output options", async () => {
  const f = await fixture();
  await expect(f.box.processes.start({ ...input, stdin: "pipe" })).rejects.toMatchObject({
    code: "UNSUPPORTED",
  });
  await expect(
    f.box.processes.start({ ...input, output: { mode: "stream" } }),
  ).rejects.toMatchObject({ code: "UNSUPPORTED" });
  await expect(
    f.box.processes.start({ ...input, output: { mode: "stream" }, maxOutputBytes: 1 }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(f.starts).toBe(0);
  const p = await f.box.processes.start(input);
  expect(await p.status()).toMatchObject({ state: "unknown" });
  await p.detach();
  await f.client.close();
});

test("callback exec dispatches once, awaits callbacks and returns original bounded bytes", async () => {
  const f = await fixture({ interactive: true, capture: true, early: "initial" });
  const chunks: string[] = [];
  const callbackGate = deferred<void>();

  const running = f.box.exec(input, {
    onOutput: async (chunk) => {
      chunks.push(chunk.text);
      await callbackGate.promise;
    },
  });

  await Bun.sleep(0);
  expect(chunks).toEqual(["initial"]);
  f.ctx.onOutput({ stream: "stderr", text: "replacement �" });
  f.capture.resolve({
    exitCode: 0,
    stdout: Uint8Array.of(0, 255),
    stderr: Uint8Array.of(128),
    truncated: true,
  });
  f.exit.resolve({ exitCode: 0 });
  f.outputEnd.resolve();
  callbackGate.resolve();
  const result = await running;
  expect([...result.stdout]).toEqual([0, 255]);
  expect([...result.stderr]).toEqual([128]);
  expect(result.truncated).toBe(true);
  expect(chunks).toEqual(["initial", "replacement �"]);
  expect(f.starts).toBe(1);
  expect(f.detaches).toBe(1);
  await f.client.close();
});

test("callback exec splits finite input and closes EOF without starting finite exec", async () => {
  const f = await fixture({ interactive: true, capture: true });
  const bytes = new Uint8Array(131_073).fill(255);
  const running = f.box.exec({ ...input, stdin: bytes }, { onOutput() {} });
  await Bun.sleep(0);
  expect(f.writes.map((b) => b.byteLength)).toEqual([65_536, 65_536, 1]);
  expect(f.closes).toBe(1);
  f.capture.resolve({
    exitCode: 0,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    truncated: false,
  });
  f.exit.resolve({ exitCode: 0 });
  f.outputEnd.resolve();
  expect((await running).exitCode).toBe(0);
  expect(f.starts).toBe(1);
  await f.client.close();
});

test("exec streams stdin of any size and form without a callback", async () => {
  async function* chunks() {
    yield new Uint8Array(100_000).fill(1);
    yield new TextEncoder().encode("tail");
  }

  const forms = [
    { stdin: chunks(), bytes: 100_004 },
    {
      stdin: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(70_000));
          controller.close();
        },
      }),
      bytes: 70_000,
    },
    { stdin: new Uint8Array(2_000_000), bytes: 2_000_000 },
  ];

  for (const form of forms) {
    const f = await fixture({ interactive: true, capture: true });
    const running = f.box.exec({ ...input, stdin: form.stdin });
    await Bun.sleep(5);
    expect(Math.max(...f.writes.map((b) => b.byteLength))).toBeLessThanOrEqual(65_536);
    expect(f.writes.reduce((total, b) => total + b.byteLength, 0)).toBe(form.bytes);
    expect(f.closes).toBe(1);
    f.capture.resolve({
      exitCode: 0,
      stdout: Uint8Array.of(42),
      stderr: new Uint8Array(),
      truncated: false,
    });
    f.exit.resolve({ exitCode: 0 });
    f.outputEnd.resolve();
    expect((await running).stdout).toEqual(Uint8Array.of(42));

    // A fully read web stream is handed back unlocked.
    if (form.stdin instanceof ReadableStream) expect(form.stdin.locked).toBe(false);
    await f.client.close();
  }
});

test("streamed exec stdin settles on exit even if the stream never ends", async () => {
  const f = await fixture({ interactive: true, capture: true });

  async function* open() {
    yield Uint8Array.of(1);
    await new Promise(() => {});
  }

  const running = f.box.exec({ ...input, stdin: open() });
  await Bun.sleep(0);
  f.capture.resolve({
    exitCode: 0,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    truncated: false,
  });
  f.exit.resolve({ exitCode: 0 });
  f.outputEnd.resolve();
  expect((await running).exitCode).toBe(0);
  expect(f.closes).toBe(0);
  await f.client.close();
});

test("streamed exec stdin cancels a web stream the command no longer reads", async () => {
  const f = await fixture({ interactive: true, capture: true });
  let cancelled = 0;

  const stdin = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1));
    },
    cancel() {
      cancelled++;
    },
  });

  const running = f.box.exec({ ...input, stdin });
  await Bun.sleep(0);
  f.capture.resolve({
    exitCode: 0,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    truncated: false,
  });
  f.exit.resolve({ exitCode: 0 });
  f.outputEnd.resolve();
  expect((await running).exitCode).toBe(0);
  await Bun.sleep(0);
  expect(cancelled).toBe(1);
  expect(stdin.locked).toBe(false);
  await f.client.close();
});

test("streamed exec stdin returns an async iterator the command no longer reads", async () => {
  const f = await fixture({ interactive: true, capture: true });
  let returned = 0;
  let pulls = 0;

  const stdin: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        pulls++;

        return pulls === 1
          ? { done: false, value: Uint8Array.of(1) }
          : new Promise<IteratorResult<Uint8Array>>(() => {});
      },
      return: async () => {
        returned++;

        return { done: true, value: undefined };
      },
    }),
  };

  const running = f.box.exec({ ...input, stdin });
  await Bun.sleep(0);
  f.capture.resolve({
    exitCode: 0,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    truncated: false,
  });
  f.exit.resolve({ exitCode: 0 });
  f.outputEnd.resolve();
  expect((await running).exitCode).toBe(0);
  await Bun.sleep(0);
  expect(returned).toBe(1);
  await f.client.close();
});

test("streamed exec stdin enforces deadlineSeconds locally and requests termination", async () => {
  const f = await fixture({ interactive: true, capture: true });
  let terminated = 0;

  Object.assign(f.native, {
    terminate: async () => {
      terminated++;

      return { status: "requested" as const };
    },
  });

  async function* open() {
    await new Promise(() => {});
    yield Uint8Array.of(1);
  }

  await expect(f.box.exec({ ...input, stdin: open(), deadlineSeconds: 1 })).rejects.toMatchObject({
    code: "TIMEOUT",
  });
  expect(terminated).toBe(1);
  await f.client.close();
});

test("callback failures preserve independently confirmed exit/capture and never replay", async () => {
  const f = await fixture({ interactive: true, capture: true });
  const gate = deferred<void>();
  const callbackFailure = new Error("private output contents");

  const running = f.box.exec(input, {
    onOutput: async () => {
      await gate.promise;
      throw callbackFailure;
    },
  });

  await Bun.sleep(0);
  f.ctx.onOutput({ stream: "stdout", text: "one" });
  f.exit.resolve({ exitCode: 7 });
  f.capture.resolve({
    exitCode: 7,
    stdout: Uint8Array.of(1),
    stderr: new Uint8Array(),
    truncated: false,
  });
  await Bun.sleep(0);
  gate.resolve();
  await expect(running).rejects.toMatchObject({
    code: "UNAVAILABLE",
    confirmedExit: { exitCode: 7 },
    output: { exitCode: 7, stdout: Uint8Array.of(1) },
    cause: callbackFailure,
  });
  expect(f.starts).toBe(1);
  expect(f.detaches).toBe(1);
  await f.client.close();
});

test("callback exec preserves ordinary nonzero results and unsupported validation has no effects", async () => {
  const f = await fixture({ interactive: true, capture: true });
  const running = f.box.exec(input, { onOutput() {} });
  await Bun.sleep(0);
  f.capture.resolve({
    exitCode: 4,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    truncated: false,
  });
  f.exit.resolve({ exitCode: 4 });
  f.outputEnd.resolve();
  await expect(running).rejects.toMatchObject({ code: "NONZERO_EXIT", result: { exitCode: 4 } });
  await expect(
    f.box.exec({ ...input, deadlineSeconds: 3 }, { onOutput() {} }),
  ).rejects.toMatchObject({
    code: "UNSUPPORTED",
    effect: "none",
    message: expect.stringContaining("process transport"),
  });
  await expect(
    f.box.exec({ ...input, deadlineSeconds: 0 }, { onOutput() {} }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT", effect: "none" });
  expect(f.starts).toBe(1);
  await f.client.close();
  const legacy = await fixture();
  await expect(legacy.box.exec(input, { onOutput() {} })).rejects.toMatchObject({
    code: "UNSUPPORTED",
  });
  expect(legacy.starts).toBe(0);
  await legacy.client.close();
});

test("callback exec rejects an advertised capture limit before dispatch", async () => {
  const f = await fixture({ interactive: true, capture: true, execMaxOutputBytes: 8 });
  await expect(
    f.box.exec({ ...input, maxOutputBytes: 9 }, { onOutput() {} }),
  ).rejects.toMatchObject({ code: "UNSUPPORTED", effect: "none" });
  expect(f.starts).toBe(0);
  await f.client.close();
});

test.each(["closed", "pipe"] as const)(
  "finite %s output honors separate native output completion after exit",
  async (stdin) => {
    const f = await fixture({ interactive: true });
    const p = await f.box.processes.start({ ...input, stdin });
    const out = p.output()[Symbol.asyncIterator]();
    f.exit.resolve({ exitCode: 0 });
    expect(await p.wait()).toEqual({ exitCode: 0, outputComplete: false });
    const next = out.next();
    await Bun.sleep(0);
    f.ctx.onOutput({ stream: "stderr", text: "final after exit" });
    expect(await next).toMatchObject({ value: { text: "final after exit" } });
    expect(await p.wait()).toMatchObject({ outputComplete: false });
    f.outputEnd.resolve();
    expect(await out.next()).toMatchObject({ done: true });
    expect(await p.wait()).toMatchObject({ outputComplete: true });
    await p.detach();
    await f.client.close();
  },
);

test("client close releases stalled callback after independently confirmed capture and exit", async () => {
  const f = await fixture({ interactive: true, capture: true });
  const entered = deferred<void>();

  const running = f.box.exec(input, {
    onOutput: async () => {
      entered.resolve();
      await new Promise(() => {});
    },
  });

  await Bun.sleep(0);
  f.ctx.onOutput({ stream: "stdout", text: "one" });
  await entered.promise;
  f.exit.resolve({ exitCode: 0 });
  f.capture.resolve({
    exitCode: 0,
    stdout: Uint8Array.of(1),
    stderr: new Uint8Array(),
    truncated: false,
  });
  f.outputEnd.resolve();
  await Bun.sleep(0);
  const result = running.catch((error) => error);
  await f.client.close();
  expect(await result).toMatchObject({
    code: "UNAVAILABLE",
    confirmedExit: { exitCode: 0 },
    output: { exitCode: 0 },
  });
  expect(f.detaches).toBe(1);
});

test("concurrent EOF caller abort cancels only its wait and does not replay shared close", async () => {
  const f = await fixture({ interactive: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe" });
  const gate = deferred<void>();
  f.setCloseGate(gate.promise);
  const first = p.closeStdin();
  await Bun.sleep(0);
  const cancel = new AbortController();
  const second = p.closeStdin({ signal: cancel.signal });
  cancel.abort();
  await expect(second).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", effect: "possible" });
  expect(f.closes).toBe(1);
  gate.resolve();
  await first;
  await p.closeStdin();
  expect(f.closes).toBe(1);
  await expect(p.write("late")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  await p.detach();
  await f.client.close();
});

test("detach cancels in-flight local input, queued input and native controls promptly without redispatch", async () => {
  const f = await fixture({ interactive: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe", output: { mode: "stream" } });
  f.setWriteGate(new Promise(() => {}));
  const first = p.write("first").catch((error) => error);
  const second = p.write("second").catch((error) => error);
  const eof = p.closeStdin().catch((error) => error);
  let statusSignal: AbortSignal | undefined;
  let terminationSignal: AbortSignal | undefined;
  f.native.status = async (context) => {
    statusSignal = context.signal;

    return new Promise(() => {});
  };

  f.native.terminate = async (context) => {
    terminationSignal = context.signal;

    return new Promise(() => {});
  };

  const status = p.status().catch((error) => error);
  const termination = p.terminate().catch((error) => error);
  await Bun.sleep(0);
  expect(f.writes).toHaveLength(1);
  await p.detach();
  expect(await first).toMatchObject({ code: "OUTCOME_UNKNOWN", effect: "possible" });
  expect(await second).toMatchObject({ code: "WAIT_ABORTED", effect: "none" });
  expect(await eof).toMatchObject({ code: "WAIT_ABORTED", effect: "none" });
  expect(await status).toMatchObject({ code: "UNAVAILABLE" });
  expect(await termination).toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(statusSignal?.aborted).toBe(true);
  expect(terminationSignal?.aborted).toBe(true);
  expect(f.writes).toHaveLength(1);
  expect(f.closes).toBe(0);
  expect(f.detaches).toBe(1);
  await f.client.close();
});

test("returning sustained output releases only output and preserves interactive control", async () => {
  const f = await fixture({ interactive: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe", output: { mode: "stream" } });
  const out = p.output()[Symbol.asyncIterator]();
  f.ctx.onOutput({ stream: "stdout", text: "one" });
  expect((await out.next()).value?.text).toBe("one");
  await out.return!();
  expect(f.outputDetaches).toBe(1);
  expect(f.detaches).toBe(0);
  await p.write("still usable");
  await p.closeStdin();
  expect(await p.status()).toMatchObject({ state: "running" });
  expect(await p.terminate()).toEqual({ status: "requested" });
  const waiting = p.wait();
  f.exit.resolve({ exitCode: 2 });
  expect(await waiting).toEqual({ exitCode: 2, outputComplete: false });
  await p.detach();
  expect(f.detaches).toBe(1);
  await f.client.close();
});

test("callback exec preserves uncertain input delivery code and effect without command replay", async () => {
  const f = await fixture({ interactive: true, capture: true });
  f.native.write = async () => {
    throw new Error("private transport input");
  };

  const running = f.box.exec({ ...input, stdin: "payload" }, { onOutput() {} });
  await expect(running).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", effect: "possible" });
  expect(f.starts).toBe(1);
  expect(f.closes).toBe(0);
  expect(f.detaches).toBe(1);
  await f.client.close();
});

test("callback failure interrupts a stalled stdin write promptly without further chunks or EOF", async () => {
  const f = await fixture({ interactive: true, capture: true });
  const writeStarted = deferred<void>();
  const gate = deferred<void>();
  let inputSignal: AbortSignal | undefined;
  f.native.write = async (bytes, context) => {
    f.writes.push(bytes);
    inputSignal = context.signal;
    writeStarted.resolve();
    await gate.promise;
  };

  const running = f.box.exec(
    { ...input, stdin: new Uint8Array(131_073) },
    {
      onOutput() {
        throw new Error("private callback failure");
      },
    },
  );

  const outcome = running.catch((error) => error);
  await writeStarted.promise;
  f.exit.resolve({ exitCode: 0 });
  f.capture.resolve({
    exitCode: 0,
    stdout: Uint8Array.of(1),
    stderr: new Uint8Array(),
    truncated: false,
  });
  await Bun.sleep(0);
  f.ctx.onOutput({ stream: "stdout", text: "progress" });
  const error = await outcome;
  expect(error).toMatchObject({
    code: "UNAVAILABLE",
    effect: "possible",
    confirmedExit: { exitCode: 0 },
    output: { exitCode: 0 },
  });
  expect(inputSignal?.aborted).toBe(true);
  expect(f.writes).toHaveLength(1);
  expect(f.closes).toBe(0);
  expect(f.detaches).toBe(1);
  expect(f.starts).toBe(1);
  gate.resolve();
  await Bun.sleep(0);
  expect(f.writes).toHaveLength(1);
  expect(f.closes).toBe(0);
  await f.client.close();
});

test("callback failure winning the stdin ACK race prevents later writes and EOF", async () => {
  const f = await fixture({ interactive: true, capture: true });
  const writeStarted = deferred<void>();
  const gate = deferred<void>();
  f.native.write = async (bytes) => {
    f.writes.push(bytes);
    writeStarted.resolve();
    await gate.promise;
  };

  const running = f.box.exec(
    { ...input, stdin: new Uint8Array(131_073) },
    {
      onOutput() {
        gate.resolve();
        throw new Error("private callback race");
      },
    },
  );

  const outcome = running.catch((error) => error);
  await writeStarted.promise;
  f.ctx.onOutput({ stream: "stdout", text: "progress" });
  expect(await outcome).toMatchObject({ code: "UNAVAILABLE", effect: "possible" });
  await Bun.sleep(0);
  expect(f.writes).toHaveLength(1);
  expect(f.closes).toBe(0);
  expect(f.starts).toBe(1);
  expect(f.detaches).toBe(1);
  await f.client.close();
});

test("callback exec preserves initiating EOF uncertainty and stops output observation", async () => {
  const f = await fixture({ interactive: true, capture: true });
  f.native.closeStdin = async () => {
    throw new Error("private EOF acknowledgement");
  };

  const running = f.box.exec({ ...input, stdin: "payload" }, { onOutput() {} });
  await expect(running).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", effect: "possible" });
  expect(f.writes).toHaveLength(1);
  expect(f.starts).toBe(1);
  expect(f.detaches).toBe(1);
  await f.client.close();
});

test("callback failure retains synchronous native exit evidence before wait settles", async () => {
  const f = await fixture({ interactive: true, capture: true });

  const running = f.box.exec(input, {
    onOutput() {
      f.confirm(17);
      throw new Error("private callback contents");
    },
  });

  const outcome = running.catch((error) => error);
  await Bun.sleep(0);
  f.ctx.onOutput({ stream: "stdout", text: "last" });
  expect(await outcome).toMatchObject({
    code: "UNAVAILABLE",
    confirmedExit: { exitCode: 17, outputComplete: false },
  });
  expect(f.starts).toBe(1);
  await f.client.close();
});

test("byte output snapshots exact native bytes, separates stderr and splits frames within queue bounds", async () => {
  const f = await fixture({ interactive: true, binary: true });
  const p = await f.box.processes.start({ ...input, output: { mode: "stream", format: "bytes" } });
  const out = p.output()[Symbol.asyncIterator]();
  const bytes = new Uint8Array(32_769).fill(255);
  bytes.set([0, 128, 192, 226], 0);
  f.ctx.onOutputBytes!({ stream: "stdout", bytes });
  bytes.fill(42);
  const first = (await out.next()).value!;
  const second = (await out.next()).value!;
  const third = (await out.next()).value!;
  expect(first.stream).toBe("stdout");
  expect(first.bytes.length).toBe(16_384);
  expect([...first.bytes.subarray(0, 4)]).toEqual([0, 128, 192, 226]);
  expect(second.bytes.length).toBe(16_384);
  expect(second.bytes[0]).toBe(255);
  expect([...third.bytes]).toEqual([255]);
  f.ctx.onOutputBytes!({ stream: "stderr", bytes: Uint8Array.of(0, 240) });
  expect((await out.next()).value).toEqual({ stream: "stderr", bytes: Uint8Array.of(0, 240) });
  f.exit.resolve({ exitCode: 0 });
  expect(await p.wait()).toMatchObject({ outputComplete: false });
  f.outputEnd.resolve();
  expect(await out.next()).toMatchObject({ done: true });
  expect(await p.wait()).toEqual({ exitCode: 0, outputComplete: true });
  await p.detach();
  await f.client.close();
});

test("byte output streams beyond 32 MiB without lifetime retention", async () => {
  const f = await fixture({ interactive: true, binary: true });
  const p = await f.box.processes.start({ ...input, output: { mode: "stream", format: "bytes" } });
  const out = p.output()[Symbol.asyncIterator]();
  const frame = new Uint8Array(16_384).fill(255);
  let count = 0;

  for (let i = 0; i < 2049; i++) {
    f.ctx.onOutputBytes!({ stream: "stdout", bytes: frame });
    const bytes = (await out.next()).value!.bytes;
    count += bytes.length;
    expect(bytes[0]).toBe(255);
  }

  expect(count).toBeGreaterThan(32 * 1024 * 1024);
  f.exit.resolve({ exitCode: 0 });
  f.outputEnd.resolve();
  expect(await out.next()).toMatchObject({ done: true });
  await p.detach();
  await f.client.close();
});

test.each(["bytes", "chunks"] as const)(
  "byte output rejects queue %s overflow but preserves process control",
  async (mode) => {
    const f = await fixture({ interactive: true, binary: true });

    const p = await f.box.processes.start({
      ...input,
      stdin: "pipe",
      output: { mode: "stream", format: "bytes" },
    });

    const out = p.output()[Symbol.asyncIterator]();

    if (mode === "chunks")
      for (let i = 0; i < 256; i++)
        f.ctx.onOutputBytes!({ stream: "stdout", bytes: Uint8Array.of(255) });
    expect(() =>
      f.ctx.onOutputBytes!({
        stream: "stdout",
        bytes: new Uint8Array(mode === "bytes" ? 65_537 : 1),
      }),
    ).toThrow();

    const reading = (async () => {
      for await (const _chunk of out) {
        /* Drain admitted prefix. */
      }
    })();

    await expect(reading).rejects.toMatchObject({ code: "OUTPUT_CAPACITY" });
    await p.write(Uint8Array.of(255));
    expect(await p.status()).toMatchObject({ state: "running" });
    expect(await p.terminate()).toEqual({ status: "requested" });
    f.exit.resolve({ exitCode: 3 });
    expect(await p.wait()).toEqual({ exitCode: 3, outputComplete: false });
    expect(f.outputDetaches).toBe(1);
    expect(f.detaches).toBe(0);
    await p.detach();
    await f.client.close();
  },
);

test("byte output rejects incompatible native callback profiles and unsupported starts", async () => {
  const f = await fixture({ interactive: true, binary: true });

  const bytes = await f.box.processes.start({
    ...input,
    output: { mode: "stream", format: "bytes" },
  });

  expect(() => f.ctx.onOutput({ stream: "stdout", text: "cannot reconstruct bytes" })).toThrow();
  await expect(bytes.output()[Symbol.asyncIterator]().next()).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
  });
  await bytes.detach();
  const text = await f.box.processes.start(input);
  expect(() => f.ctx.onOutputBytes!({ stream: "stdout", bytes: Uint8Array.of(255) })).toThrow();
  await expect(text.output()[Symbol.asyncIterator]().next()).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
  });
  await text.detach();
  await f.client.close();
  const old = await fixture({ interactive: true });
  await expect(
    old.box.processes.start({ ...input, output: { mode: "stream", format: "bytes" } }),
  ).rejects.toMatchObject({ code: "UNSUPPORTED", effect: "none" });
  expect(old.starts).toBe(0);
  await old.client.close();
});

test.each(["SIGTERM", "SIGKILL"] as const)(
  "pre-aborted %s rejects without dispatch or consuming the shared request",
  async (signal) => {
    const f = await fixture({ interactive: true, extensions: true });
    let terminations = 0;

    f.native.terminate = async () => {
      terminations++;

      return { status: "requested" };
    };

    const p = await f.box.processes.start({ ...input, output: { mode: "stream" } });

    await expect(p.signal(signal, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: "WAIT_ABORTED",
      effect: "none",
      provider: p.provider,
      sandboxId: f.box.id,
    });
    expect(f.signals).toBe(0);
    expect(terminations).toBe(0);
    expect(await p.signal(signal)).toEqual({ status: "requested" });
    expect(await p.signal(signal)).toEqual({ status: "requested" });
    expect(f.signals).toBe(signal === "SIGTERM" ? 1 : 0);
    expect(terminations).toBe(signal === "SIGKILL" ? 1 : 0);
    await f.client.close();
  },
);

test("named signals dispatch once per handle without implicit escalation", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  const p = await f.box.processes.start({ ...input, output: { mode: "stream" } });
  expect(await p.signal("SIGTERM")).toEqual({ status: "requested" });
  expect(await p.signal("SIGTERM")).toEqual({ status: "requested" });
  expect(f.signals).toBe(1);
  // SAFETY: Runtime callers can pass unsupported signal strings.
  await expect(p.signal("SIGINT" as never)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(f.signals).toBe(1);
  await f.client.close();
});

test("park preserves stdin and reference; reopening reports a permanent observation gap", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe", output: { mode: "stream" } });
  const saved = JSON.parse(JSON.stringify(p.reference()));
  expect(p.outputGap).toBe(false);
  await p.disconnect();
  await p.disconnect();
  expect(f.parks).toBe(1);
  expect(f.closes).toBe(0);
  expect(f.detaches).toBe(0);
  await expect(p.write("stale")).rejects.toMatchObject({ code: "UNAVAILABLE" });
  const q = await f.box.processes.reopen(saved);
  expect(q.outputGap).toBe(true);
  expect(f.reopens).toBe(1);
  expect(f.starts).toBe(1);
  await q.write("fresh");
  f.ctx.onOutput({ stream: "stdout", text: "fresh" });
  f.exit.resolve({ exitCode: 0 });
  f.outputEnd.resolve();
  const chunks = [];

  for await (const chunk of q.output()) chunks.push(chunk);
  expect(chunks).toEqual([{ stream: "stdout", text: "fresh" }]);
  expect(await q.wait()).toEqual({ exitCode: 0, outputComplete: false });
  await f.client.close();
});

test("foreign, expired and malformed references reject before reopening", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  const p = await f.box.processes.start({ ...input, output: { mode: "stream" } });
  const ref = p.reference();

  for (const changed of [
    { ...ref, sandboxId: "other" },
    { ...ref, provider: "other" },
    { ...ref, scope: { ...ref.scope, authority: { kind: "fixture", id: "other" } } },
  ]) {
    await expect(f.box.processes.reopen(changed)).rejects.toMatchObject({ code: "CONFLICT" });
  }

  await expect(
    f.box.processes.reopen({ ...ref, expiresAt: "2000-01-01T00:00:00.000Z" }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  // SAFETY: Runtime reference validation must reject missing native selectors.
  await expect(
    f.box.processes.reopen({ ...ref, native: undefined } as never),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(f.reopens).toBe(0);
  await f.client.close();
});

test("explicit terminal has combined bytes, dimensions and resize without EOF", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  const p = await f.box.terminals.start({ ...input, columns: 80, rows: 24 });
  expect("closeStdin" in p).toBe(false);
  expect(p.reference().profile).toBe("terminal");
  const iterator = p.output()[Symbol.asyncIterator]();
  f.ctx.onOutputBytes!({ stream: "stdout", bytes: Uint8Array.of(0, 255) });
  expect((await iterator.next()).value).toEqual(Uint8Array.of(0, 255));
  await p.resize({ columns: 120, rows: 40 });
  expect(f.sizes).toEqual([{ columns: 120, rows: 40 }]);
  await expect(p.resize({ columns: 0, rows: 24 })).rejects.toMatchObject({
    code: "INVALID_ARGUMENT",
  });
  await p.disconnect();
  const reopened = await f.box.terminals.reopen(p.reference());
  expect(reopened.outputGap).toBe(true);
  await f.client.close();
});

test("older adapters reject extensions without starting a terminal", async () => {
  const f = await fixture({ interactive: true });
  await expect(f.box.terminals.start({ ...input, columns: 80, rows: 24 })).rejects.toMatchObject({
    code: "UNSUPPORTED",
  });
  expect(f.starts).toBe(0);
  const p = await f.box.processes.start({ ...input, output: { mode: "stream" } });
  expect(() => p.reference()).toThrow();
  await expect(p.signal("SIGTERM")).rejects.toMatchObject({ code: "UNSUPPORTED" });
  await expect(p.disconnect()).rejects.toMatchObject({ code: "UNSUPPORTED" });
  await f.client.close();
});

test("uncertain SIGKILL and terminate share one dispatch across both method names", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  let kills = 0;
  f.native.terminate = async () => {
    kills++;
    throw new Error("lost ACK");
  };

  const p = await f.box.processes.start({ ...input, output: { mode: "stream" } });
  await expect(p.signal("SIGKILL")).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  await expect(p.terminate()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  await expect(p.signal("SIGKILL")).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(kills).toBe(1);
  await f.client.close();
});

test("uncertain resize disables queued and later resize dispatch", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  let resizes = 0;
  f.native.resize = async () => {
    resizes++;
    throw new Error("lost ACK");
  };

  const p = await f.box.terminals.start({ ...input, columns: 80, rows: 24 });
  const first = p.resize({ columns: 100, rows: 30 });
  const second = p.resize({ columns: 120, rows: 40 });
  const results = await Promise.allSettled([first, second]);
  expect(results).toMatchObject([
    { status: "rejected", reason: { code: "OUTCOME_UNKNOWN" } },
    { status: "rejected", reason: { code: "OUTCOME_UNKNOWN" } },
  ]);
  const later = await Promise.allSettled([p.resize({ columns: 100, rows: 30 })]);
  expect(later).toMatchObject([{ status: "rejected", reason: { code: "OUTCOME_UNKNOWN" } }]);
  expect(resizes).toBe(1);
  await f.client.close();
});

test("lost park acknowledgement fences old input and detach cannot send EOF", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  f.native.disconnect = async () => {
    throw new Error("lost park ACK");
  };

  const p = await f.box.processes.start({ ...input, stdin: "pipe", output: { mode: "stream" } });
  await expect(p.disconnect()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  await expect(p.write("stale")).rejects.toMatchObject({ code: "UNAVAILABLE" });
  await expect(p.signal("SIGTERM")).rejects.toMatchObject({ code: "UNAVAILABLE" });
  await p.detach();
  expect(f.detaches).toBe(0);
  expect(f.closes).toBe(0);
  expect(p.reference().stdin).toBe("pipe");
  await f.client.close();
});

test("late reopened handles park without closing preserved stdin", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe", output: { mode: "stream" } });
  const ref = p.reference();
  await p.disconnect();
  const late = deferred<NativeProcess>();
  f.client.session.processes!.reopen = () => late.promise;
  const controller = new AbortController();
  const pending = f.box.processes.reopen(ref, { signal: controller.signal });
  await Promise.resolve();
  await Promise.resolve();
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  late.resolve(f.native);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.parks).toBe(2);
  expect(f.detaches).toBe(0);
  expect(f.closes).toBe(0);
  await f.client.close();
});

test("references snapshot selectors and preserve known stdin EOF", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe", output: { mode: "stream" } });
  const first = p.reference();
  first.native = { tag: "changed" };
  first.profile = "terminal";
  expect(p.reference().native).toEqual({ tag: "random-selector" });
  expect(p.reference().profile).toBe("process");
  await p.closeStdin();
  expect(p.reference().stdin).toBe("closed");
  await f.client.close();
});

test("cyclic, huge and deeply nested native selectors cannot become persisted references", async () => {
  for (const kind of ["cycle", "huge", "deep"] as const) {
    const f = await fixture({ interactive: true, extensions: true });

    type CyclicSelector = { self?: import("@beachside/adapter").Json };

    const cyclic: CyclicSelector = {};
    let native: import("@beachside/adapter").Json = cyclic;

    if (kind === "cycle") cyclic.self = cyclic;

    if (kind === "huge") native = { text: "x".repeat(4097) };

    if (kind === "deep") for (let depth = 0; depth < 40; depth++) native = { inner: native };
    Object.assign(f.native, { reference: native });
    const p = await f.box.processes.start({ ...input, output: { mode: "stream" } });
    expect(() => p.reference()).toThrow();
    await f.client.close();
  }
});

test("malformed separate terminal stderr preserves independently confirmed exit evidence", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  const p = await f.box.terminals.start({ ...input, columns: 80, rows: 24 });
  f.confirm(7);
  expect(() => f.ctx.onOutputBytes!({ stream: "stderr", bytes: Uint8Array.of(1) })).toThrow();
  await expect(p.output()[Symbol.asyncIterator]().next()).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
    confirmedExit: { exitCode: 7, outputComplete: false },
  });
  expect(await p.wait()).toEqual({ exitCode: 7, outputComplete: false });
  await f.client.close();
});

test("reopen snapshots nested native selectors before its asynchronous dispatch", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe", output: { mode: "stream" } });
  const selector = { tag: "original", generation: { id: "original-generation" } };
  const saved = { ...p.reference(), native: selector };
  let selected: import("@beachside/adapter").Json | undefined;
  f.client.session.processes!.reopen = async (request) => {
    selected = request.reference;

    return f.native;
  };

  const pending = f.box.processes.reopen(saved);
  selector.tag = "changed";
  selector.generation.id = "changed-generation";
  await pending;
  expect(selected).toEqual({ tag: "original", generation: { id: "original-generation" } });
  await f.client.close();
});

test.each(["write", "EOF"] as const)(
  "reference preserves uncertain %s delivery instead of restoring healthy pipe input",
  async (kind) => {
    const f = await fixture({ interactive: true, extensions: true });
    const p = await f.box.processes.start({ ...input, stdin: "pipe", output: { mode: "stream" } });

    const lost = async () => {
      throw new Error("lost input ACK");
    };

    if (kind === "write") f.native.write = lost;
    else f.native.closeStdin = lost;

    const result = await Promise.allSettled([
      kind === "write" ? p.write("possibly accepted") : p.closeStdin(),
    ]);

    expect(result).toMatchObject([
      { status: "rejected", reason: { code: "OUTCOME_UNKNOWN", effect: "possible" } },
    ]);
    let failure;

    try {
      p.reference();
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ code: "OUTCOME_UNKNOWN", effect: "possible" });

    if (result[0].status === "rejected") expect(failure).toBe(result[0].reason);
    expect(f.reopens).toBe(0);
    await f.client.close();
  },
);

test("SIGKILL aliases native terminate even when the adapter has no separate signal hook", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  let kills = 0;
  f.native.signal = undefined;
  f.native.terminate = async () => {
    kills++;

    return { status: "requested" };
  };

  const p = await f.box.processes.start({ ...input, output: { mode: "stream" } });
  expect(await p.signal("SIGKILL")).toEqual({ status: "requested" });
  expect(await p.terminate()).toEqual({ status: "requested" });
  expect(kills).toBe(1);
  await f.client.close();
});

test("reference rejects pending shared EOF acknowledgement until confirmed closed after another waiter aborts", async () => {
  const f = await fixture({ interactive: true, extensions: true });
  const p = await f.box.processes.start({ ...input, stdin: "pipe", output: { mode: "stream" } });
  const gate = deferred<void>();
  f.setCloseGate(gate.promise);
  const first = p.closeStdin();
  await Bun.sleep(0);

  const pendingReferenceFailure = () => {
    try {
      p.reference();
    } catch (error) {
      return error;
    }
  };

  expect(pendingReferenceFailure()).toMatchObject({ code: "OUTCOME_UNKNOWN", effect: "possible" });
  const cancel = new AbortController();
  const second = p.closeStdin({ signal: cancel.signal });
  cancel.abort();
  await expect(second).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", effect: "possible" });
  expect(pendingReferenceFailure()).toMatchObject({ code: "OUTCOME_UNKNOWN", effect: "possible" });
  expect(f.closes).toBe(1);
  gate.resolve();
  await first;
  expect(p.reference().stdin).toBe("closed");
  await f.client.close();
});
