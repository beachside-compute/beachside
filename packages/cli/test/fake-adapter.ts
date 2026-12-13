import { spawnSync } from "node:child_process";
import { cpSync, createReadStream, createWriteStream, existsSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  AdapterError,
  AdapterFilesystemError,
  bindAdapter,
  defineAdapter,
  Preserve,
  type ExecInput,
  type SandboxReference,
} from "@beachside/adapter";
import { AdapterImage } from "beachside";
import { createFakeAdapter } from "@beachside-internal/provider-fake";
import { z } from "zod";

function fakeCredentials() {
  const url = process.env.BEACHSIDE_FAKE_URL;
  const token = process.env.BEACHSIDE_FAKE_TOKEN;

  if (!url || !token) throw new Error("BEACHSIDE_FAKE_URL and BEACHSIDE_FAKE_TOKEN are required");

  return { url, token };
}

function baseDefinition() {
  return createFakeAdapter(fakeCredentials());
}

function deferredFake(factory: () => ReturnType<typeof createFakeAdapter>) {
  return bindAdapter(
    defineAdapter({
      name: "fake",
      displayName: "Fake test provider",
      config: z.strictObject({}),
      credentials: z.strictObject({}),
      connect: ({ host }) => factory().connect({ config: {}, credentials: {}, host }),
    }),
    {},
    {},
  );
}

/** A bound fake adapter so CLI processes in tests reach the test's fake provider server. */
export const fake = deferredFake(baseDefinition);

/** The fake adapter behind a token credential, to prove how the CLI resolves credentials. */
export const guarded = defineAdapter({
  name: "fake",
  displayName: "Fake test provider with a token",
  config: z.strictObject({}),
  credentials: z.strictObject({ token: z.string() }),
  async connect({ credentials, host }) {
    const { token } = fakeCredentials();

    if (credentials.token !== token) throw new Error(`wrong token ${credentials.token}`);

    return baseDefinition().connect({ config: {}, credentials: {}, host });
  },
});

/** The fake adapter without create-time env, like a provider that cannot guarantee it. */
export const withoutCreateEnv = bindAdapter(
  defineAdapter({
    name: "fake",
    displayName: "Fake test provider without create env",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect({ host }) {
      const session = await baseDefinition().connect({ config: {}, credentials: {}, host });

      return { ...session, supports: { ...session.supports, createEnv: false } };
    },
  }),
  {},
  {},
);

/** The fake adapter with an SSH target hook, like boxd; the target is never minted by doctor. */
export const withSsh = bindAdapter(
  defineAdapter({
    name: "fake",
    displayName: "Fake test provider with SSH targets",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect({ host }) {
      const session = await baseDefinition().connect({ config: {}, credentials: {}, host });

      return {
        ...session,
        ssh: {
          supports: {
            auth: "password",
            publicKey: "unused",
            scope: "sandbox",
            hostKeys: false,
            expires: false,
            proxy: "none",
          },
          async target() {
            throw new Error("doctor must not request an SSH target");
          },
        },
      };
    },
  }),
  {},
  {},
);

/** A fixture observation of a fake sandbox in `state`. */
function lifecycleObservation(reference: SandboxReference, state: "running" | "suspended") {
  const unknown = { status: "unknown" as const, reason: "fixture" };

  return {
    reference,
    state,
    nativeState: state,
    observedAt: new Date().toISOString(),
    expires: unknown,
    idleStop: unknown,
    retention: unknown,
    execution: unknown,
  };
}

/** The fake adapter with native suspend and resume, and a `resources` config like Daytona's. */
export const suspending = defineAdapter({
  name: "fake",
  displayName: "Fake test provider that suspends",
  config: z.strictObject({
    resources: z.strictObject({ vcpus: z.number(), memoryMiB: z.number() }).optional(),
  }),
  credentials: z.strictObject({}),
  async connect({ host }) {
    const session = await baseDefinition().connect({ config: {}, credentials: {}, host });

    return {
      ...session,
      suspend: {
        async prepare(input) {
          return {
            ...input,
            intent: { action: "suspend" as const, preserve: Preserve.FILESYSTEM },
          };
        },
        async submit(input) {
          return {
            reference: input.sandbox.reference,
            preserve: Preserve.FILESYSTEM,
            processes: "terminated" as const,
            connections: "dropped" as const,
            observation: lifecycleObservation(input.sandbox.reference, "suspended"),
          };
        },
      },
      resume: {
        async prepare(input) {
          return { ...input, intent: { action: "resume" as const } };
        },
        async submit(input) {
          return {
            reference: input.sandbox.reference,
            execution: "fresh" as const,
            executionIdentity: { status: "unknown" as const, reason: "fixture" },
            connections: "dropped" as const,
            observation: lifecycleObservation(input.sandbox.reference, "running"),
          };
        },
      },
    };
  },
});

/** The suspending fake whose sandboxes are already asleep: suspend answers CONFLICT, inspect says suspended. */
export const alreadySuspended = defineAdapter({
  ...suspending,
  async connect(input) {
    const session = await suspending.connect(input);

    return {
      ...session,
      suspend: {
        ...session.suspend!,
        async prepare() {
          throw new AdapterError("CONFLICT", "The sandbox is already suspended");
        },
      },
      async inspect(box, ctx) {
        const info = await session.inspect!(box, ctx);

        return info && { ...info, state: "suspended" as const };
      },
    };
  },
});

/** The fake adapter without image inspection, inventory or deletion, like boxd or Vercel. */
export const plain = bindAdapter(
  defineAdapter({
    name: "fake",
    displayName: "Fake test provider without image management",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect({ host }) {
      const {
        imageInspect: _inspect,
        imageList: _list,
        imageListCoverage: _coverage,
        imageDelete: _delete,
        ...session
      } = await baseDefinition().connect({ config: {}, credentials: {}, host });

      return session;
    },
  }),
  {},
  {},
);

/** The fake adapter with its byte-streaming process transport; BEACHSIDE_FAKE_TERMINATIONS logs terminations. */
function streamingAdapter(holdMs: number, textOnly = false) {
  return bindAdapter(
    defineAdapter({
      name: "fake",
      displayName: "Fake test provider that streams process output",
      config: z.strictObject({}),
      credentials: z.strictObject({}),
      async connect({ host }) {
        const processing = createFakeAdapter({
          ...fakeCredentials(),
          processes: { holdMs, textOnly },
        });

        const session = await processing.connect({ config: {}, credentials: {}, host });
        const processes = session.processes!;

        return {
          ...session,
          processes: {
            ...processes,
            async start(
              input: Parameters<typeof processes.start>[0],
              ctx: Parameters<typeof processes.start>[1],
            ) {
              const native = await processes.start(input, ctx);
              const terminate = native.terminate!;

              return Object.assign(native, {
                async terminate(context: Parameters<typeof terminate>[0]) {
                  const terminations = process.env.BEACHSIDE_FAKE_TERMINATIONS;

                  if (terminations) await appendFile(terminations, "terminate\n");

                  return terminate(context);
                },
              });
            },
          },
        };
      },
    }),
    {},
    {},
  );
}

/** Streams each seeded command's output, then exits, like Daytona, E2B or Vercel. */
export const streaming = streamingAdapter(0);

/** Streams the output, then keeps running for a minute unless it is terminated. */
export const hanging = streamingAdapter(60_000);

/** Streams text only and keeps running, like Boat. */
export const hangingText = streamingAdapter(60_000, true);

/** The fake session with its simulated image build; BEACHSIDE_FAKE_BUILDS logs every build. */
async function buildingSession(
  host: Parameters<ReturnType<typeof createFakeAdapter>["connect"]>[0]["host"],
) {
  const building = createFakeAdapter({ ...fakeCredentials(), imageBuild: true });
  const session = await building.connect({ config: {}, credentials: {}, host });
  const build = session.imageBuild;

  if (!build || !("submit" in build)) throw new Error("The fake must build images");

  return {
    ...session,
    imageBuild: {
      ...build,
      async submit(
        input: Parameters<typeof build.submit>[0],
        ctx: Parameters<typeof build.submit>[1],
      ) {
        const builds = process.env.BEACHSIDE_FAKE_BUILDS;

        if (builds) await appendFile(builds, `${input.source.value}\n`);

        return build.submit(input, ctx);
      },
    },
  };
}

/**
 * The fake adapter with its simulated image build, standing in for build-first providers such as
 * E2B. Each build is a new fake image; a `lost/` reference loses the build and delete responses.
 */
export const builder = bindAdapter(
  defineAdapter({
    name: "fake",
    displayName: "Fake test provider that builds images",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    connect: ({ host }) => buildingSession(host),
  }),
  {},
  {},
);

/** The builder with a default OCI image in its config, like a Daytona profile's `environment`. */
export const builderWithImage = bindAdapter(
  defineAdapter({
    name: "fake",
    displayName: "Fake test provider that builds images, with a default image",
    config: z.strictObject({
      environment: z.strictObject({ kind: z.literal("oci"), value: z.string() }).optional(),
    }),
    credentials: z.strictObject({}),
    connect: ({ host }) => buildingSession(host),
  }),
  {},
  {},
);

/**
 * A builder whose image delete fails outside the SDK's operation tracking, so the outcome is
 * unknown and no operation reference exists to observe. Connecting patches this process's SDK.
 */
export const unobservableDelete = bindAdapter(
  defineAdapter({
    name: "fake",
    displayName: "Fake test provider whose image deletes cannot be observed",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect({ host }) {
      AdapterImage.prototype.delete = async () => {
        throw new Error("Fake image delete failed without an operation reference");
      };

      return buildingSession(host);
    },
  }),
  {},
  {},
);

/** The builder connected to another account, so references saved by `builder` do not match it. */
export const otherAccount = bindAdapter(
  defineAdapter({
    name: "fake",
    displayName: "Fake test provider in another account",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect({ host }) {
      const session = await buildingSession(host);

      return {
        ...session,
        scope: { ...session.scope, authority: { kind: "fixture", id: "other" } },
      };
    },
  }),
  {},
  {},
);

function snapshottingDefinition() {
  return createFakeAdapter({ ...fakeCredentials(), snapshots: true });
}

/** The fake adapter with simulated filesystem snapshots, like Daytona, E2B or Modal. */
export const snapshotting = deferredFake(snapshottingDefinition);

/**
 * Snapshots whose capture completes but leaves the source restart unsent, like a Daytona capture
 * that outlives the adapter's wait: only an explicit continuation finishes it.
 */
const restartPendingDefinition = defineAdapter({
  name: "fake",
  displayName: "Fake test provider whose captures wait for an explicit restart",
  config: z.strictObject({}),
  credentials: z.strictObject({}),
  async connect({ host }) {
    const session = await snapshottingDefinition().connect({ config: {}, credentials: {}, host });
    const capture = session.snapshotCapture;
    const observe = capture && "observe" in capture ? capture.observe : undefined;

    if (!capture || !("submit" in capture) || !observe)
      throw new Error("The snapshotting fake has no recoverable capture");

    return {
      ...session,
      snapshotCapture: {
        ...capture,
        async submit(input, ctx) {
          const result = await capture.submit(input, ctx);

          if (!("snapshot" in result)) return result;

          return ctx.unknown("Capture completed; source restart requires explicit continuation", {
            kind: "snapshot_capture",
            status: "partial",
            snapshot: { ...result.snapshot.reference, kind: "snapshot" },
            capture: result.capture,
            restart: { status: "not-submitted" },
          });
        },
        async continue(attempt, ctx) {
          // Set to leave the capture uncertain, as an interrupted CLI would.
          if (process.env.BEACHSIDE_FAKE_HOLD_RESTART === "1")
            return ctx.unknown("Source restart was not sent");

          const observed = await observe(attempt, {
            signal: ctx.signal,
            deadline: Date.now() + 5000,
            pending: ctx.pending,
            unknown: ctx.unknown,
          });

          return observed ?? ctx.unknown("Fake capture is not visible yet");
        },
      },
    };
  },
});

export const restartPending = bindAdapter(restartPendingDefinition, {}, {});

/** Sandbox paths of the file-streaming fake live under BEACHSIDE_FAKE_FILES on the test host. */
function hostPath(path: string): string {
  const streamedFiles = process.env.BEACHSIDE_FAKE_FILES;

  if (!streamedFiles) throw new Error("BEACHSIDE_FAKE_FILES is required");

  return join(streamedFiles, path);
}

/** The fake adapter with incremental file streams, like boxd, Daytona, E2B or Vercel. */
export const fileStreaming = bindAdapter(
  defineAdapter({
    name: "fake",
    displayName: "Fake test provider that streams files",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect({ host }) {
      const session = await baseDefinition().connect({ config: {}, credentials: {}, host });

      return {
        ...session,
        files: {
          ...session.files!,
          async readStream(input: { path: string }) {
            const chunks = createReadStream(hostPath(input.path))[Symbol.asyncIterator]();

            return new ReadableStream<Uint8Array>({
              async pull(controller) {
                const next = await chunks.next();

                if (next.done) controller.close();
                else controller.enqueue(new Uint8Array(next.value));
              },
              async cancel() {
                await chunks.return?.();
              },
            });
          },
          async writeStream(input: {
            path: string;
            bytes: AsyncIterable<Uint8Array>;
            overwrite: boolean;
          }) {
            const target = hostPath(input.path);
            let bytesWritten = 0;
            await mkdir(dirname(target), { recursive: true });

            try {
              await pipeline(
                async function* () {
                  for await (const chunk of input.bytes) {
                    bytesWritten += chunk.byteLength;
                    yield chunk;
                  }
                },
                createWriteStream(target, { flags: input.overwrite ? "w" : "wx" }),
              );
            } catch (cause) {
              if (cause instanceof Error && "code" in cause && cause.code === "EEXIST")
                throw new AdapterFilesystemError("CONFLICT", "File exists", { effect: "none" });
              throw cause;
            }

            return { bytesWritten };
          },
        },
      };
    },
  }),
  {},
  {},
);

/**
 * Streams output and takes incremental stdin, like Daytona, E2B or Vercel. Each command appends
 * its input to BEACHSIDE_FAKE_STDIN and exits once its stdin is closed; a buffered exec captures
 * the number of input bytes as stdout.
 */
export const stdinStreaming = bindAdapter(
  defineAdapter({
    name: "fake",
    displayName: "Fake test provider that streams stdin",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect({ host }) {
      const processing = createFakeAdapter({ ...fakeCredentials(), processes: { holdMs: 0 } });
      const session = await processing.connect({ config: {}, credentials: {}, host });
      const processes = session.processes!;
      const stdinLog = process.env.BEACHSIDE_FAKE_STDIN;

      const failAfter = process.env.BEACHSIDE_FAKE_STDIN_FAIL_AFTER
        ? Number(process.env.BEACHSIDE_FAKE_STDIN_FAIL_AFTER)
        : undefined;

      return {
        ...session,
        processes: {
          ...processes,
          supports: {
            ...processes.supports,
            stdin: "bytes" as const,
            execCapture: "bytes" as const,
          },
          async start(
            input: Parameters<typeof processes.start>[0],
            ctx: Parameters<typeof processes.start>[1],
          ) {
            const native = await processes.start(input, ctx);
            let closed = false;
            let received = 0;
            let open: () => void = () => undefined;

            const gate = new Promise<void>((resolve) => {
              open = resolve;
            });

            return {
              get confirmedExit() {
                return closed ? native.confirmedExit : undefined;
              },
              wait: async () => {
                await gate;

                return native.wait();
              },
              outputDone: gate.then(() => native.outputDone),
              // Buffered exec captures the byte count received, like `wc -c`.
              capture: gate.then(async () => ({
                exitCode: (await native.wait()).exitCode,
                stdout: new TextEncoder().encode(`${received}\n`),
                stderr: new Uint8Array(),
                truncated: false,
              })),
              detachOutput: () => native.detachOutput!(),
              async terminate(context: Parameters<NonNullable<typeof native.terminate>>[0]) {
                closed = true;
                open();

                return native.terminate!(context);
              },
              detach: () => native.detach(),
              async write(bytes: Uint8Array) {
                if (failAfter !== undefined && received + bytes.byteLength > failAfter)
                  throw new AdapterError("UNAVAILABLE", "Fake stdin transport dropped");
                received += bytes.byteLength;

                if (stdinLog) await appendFile(stdinLog, bytes);
              },
              async closeStdin() {
                closed = true;
                open();
              },
            };
          },
        },
      };
    },
  }),
  {},
  {},
);

/** The local folder that stands in for one fake sandbox's home, under BEACHSIDE_FAKE_HOMES. */
function localHome(id: string): string {
  const homes = process.env.BEACHSIDE_FAKE_HOMES;

  if (!homes) throw new Error("BEACHSIDE_FAKE_HOMES is required for the local-shell fake");

  return join(homes, id);
}

/**
 * The snapshotting fake whose exec runs a real local `sh` in a folder per sandbox, so setup
 * steps, their state file and their failures behave as they would in a sandbox.
 */
export const localShell = bindAdapter(
  defineAdapter({
    name: "fake",
    displayName: "Fake test provider with a local shell",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect({ host }) {
      // With BEACHSIDE_FAKE_RESTART_PENDING, captures wait for an explicit restart, like Daytona.
      const base =
        process.env.BEACHSIDE_FAKE_RESTART_PENDING === "1"
          ? restartPendingDefinition
          : snapshottingDefinition();

      const session = await base.connect({ config: {}, credentials: {}, host });

      const exec = async (input: ExecInput) => {
        const home = localHome(input.sandbox.id);

        await mkdir(home, { recursive: true });

        // The sandbox's create-time env lives on the fake server, as it would on a provider.
        const { url, token } = fakeCredentials();

        const state = await fetch(new URL("/_test/state", url), {
          headers: { Authorization: `Bearer ${token}` },
        });

        // SAFETY: The fake's test state endpoint returns its resources in this shape.
        const { resources } = (await state.json()) as {
          resources: { ref: { nativeId: string }; env?: Record<string, string> }[];
        };

        const sandboxEnv =
          resources.find((resource) => resource.ref.nativeId === input.sandbox.id)?.env ?? {};

        const [file, ...args] =
          input.command.kind === "shell" ? ["sh", "-c", input.command.script] : input.command.argv;

        const result = spawnSync(file!, args, {
          cwd: input.cwd ?? home,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: home,
            ...sandboxEnv,
            ...input.env,
          },
          input: input.stdin,
          timeout: (input.deadlineSeconds ?? 300) * 1000,
        });

        return {
          exitCode: result.status ?? 127,
          stdout: new Uint8Array(result.stdout ?? []),
          stderr: new Uint8Array(result.stderr ?? []),
          truncated: false,
        };
      };

      const { processes: _processes, ...rest } = session;
      const capture = session.snapshotCapture;
      const restore = session.snapshotRestore;

      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- A mutation is a function or a recoverable object.
      if (!capture || !restore || typeof capture === "function" || typeof restore === "function")
        throw new Error("The snapshotting fake has recoverable snapshot mutations");

      // A snapshot keeps a copy of the home folder; a restore starts from that copy.
      const snapshotCapture: typeof capture = {
        ...capture,
        async submit(input, ctx) {
          const result = await capture.submit(input, ctx);

          const id = z
            .object({ snapshot: z.object({ reference: z.object({ nativeId: z.string() }) }) })
            .safeParse(result);

          if (id.success)
            cpSync(
              localHome(input.sandbox.id),
              localHome(`snap-${id.data.snapshot.reference.nativeId}`),
              {
                recursive: true,
              },
            );

          return result;
        },
      };

      const create = session.create;

      if (!("submit" in create))
        throw new Error("The local shell fixture requires recoverable create");

      const prepareCreate = create.prepare;

      if (!prepareCreate) throw new Error("The local shell fixture requires create preparation");

      const prepareRestore = restore.prepare;

      const snapshotRestore: typeof restore = {
        ...restore,
        ...(process.env.BEACHSIDE_FAKE_NO_RESTORE_ENV === "1" && {
          options: { ...restore.options, env: false },
        }),
        ...(prepareRestore && {
          async prepare(input, ctx) {
            const prepared = await prepareRestore(
              {
                ...input,
                request: { ...input.request, networkPolicy: "blocked" },
              },
              ctx,
            );

            return {
              ...prepared,
              request: { ...prepared.request, networkPolicy: input.request.networkPolicy },
            };
          },
        }),
        async submit(input, ctx) {
          const result = await restore.submit(
            {
              ...input,
              request: { ...input.request, networkPolicy: "blocked" },
            },
            ctx,
          );

          const id = z.object({ id: z.string() }).safeParse(result);
          const saved = localHome(`snap-${input.snapshot.nativeId}`);

          if (id.success && existsSync(saved))
            cpSync(saved, localHome(id.data.id), { recursive: true });

          return result;
        },
      };

      return {
        ...rest,
        supports: { ...rest.supports, network: ["internet", "blocked"] },
        defaultNetworkPolicy: "internet",
        create: {
          ...create,
          async prepare(input, ctx) {
            const prepared = await prepareCreate({ ...input, networkPolicy: "blocked" }, ctx);

            return { ...prepared, networkPolicy: input.networkPolicy };
          },
          submit(input, ctx) {
            return create.submit({ ...input, networkPolicy: "blocked" }, ctx);
          },
        },
        snapshotCapture,
        snapshotRestore,
        ...(session.snapshotInspect && {
          async snapshotInspect(ref, ctx) {
            const info = await session.snapshotInspect!(ref, ctx);

            return {
              ...info,
              restore: { ...info.restore, networkPolicies: ["internet", "blocked"] },
            };
          },
        }),
        ...(session.resourceCapabilities && {
          async resourceCapabilities(target, ctx) {
            const caps = await session.resourceCapabilities!(target, ctx);

            if (caps.restore?.status === "supported") {
              return {
                ...caps,
                restore: {
                  status: "supported",
                  value: { ...caps.restore.value, networkPolicies: ["internet", "blocked"] },
                },
              };
            }

            return caps;
          },
        }),
        // Like Daytona: with BEACHSIDE_FAKE_CAPTURE_NEEDS_SANDBOX, capture is judged only on a sandbox.
        async snapshotProfiles(target, ctx) {
          if (process.env.BEACHSIDE_FAKE_CAPTURE_NEEDS_SANDBOX === "1" && !target.sandbox)
            return { status: "unknown", reason: "Capture eligibility needs a source sandbox" };

          return session.snapshotProfiles!(target, ctx);
        },
        exec: Object.assign(exec, { finiteStdin: "bytes" as const }),
      };
    },
  }),
  {},
  {},
);

/** The fake adapter with a token the fake provider refuses, like a revoked API key. */
export const rejected = deferredFake(() => {
  const { url, token } = fakeCredentials();

  return createFakeAdapter({ url, token: `${token}-revoked` });
});

/** The fake adapter whose connect refuses the key outright, like a provider checking it up front. */
export const refusing = defineAdapter({
  name: "fake",
  displayName: "Fake test provider that refuses its key at connect",
  config: z.strictObject({}),
  credentials: z.strictObject({}),
  async connect() {
    throw new AdapterError("UNAUTHENTICATED", "The fake provider refused the key");
  },
});

/** Simulated add-on commands: no installers, tailnet login, or remote processes run. */
export const rexAddons = bindAdapter(
  defineAdapter({
    name: "fake",
    displayName: "Fake test provider with Rex add-on replies",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect({ host }) {
      const { processes: _processes, ...session } = await baseDefinition().connect({
        config: {},
        credentials: {},
        host,
      });

      const create = session.create;

      if (!("submit" in create)) throw new Error("The add-on fixture requires recoverable create");

      const prepare = create.prepare;

      if (!prepare) throw new Error("The add-on fixture requires create preparation");

      return {
        ...session,
        // Provisioning is simulated: advertise internet to the CLI while retaining the
        // fake provider's blocked network for its stored resource.
        supports: { ...session.supports, network: ["internet"] },
        create: {
          ...create,
          async prepare(input, ctx) {
            const prepared = await prepare({ ...input, networkPolicy: "blocked" }, ctx);

            return { ...prepared, networkPolicy: input.networkPolicy };
          },
          submit(input, ctx) {
            return create.submit({ ...input, networkPolicy: "blocked" }, ctx);
          },
        },
        exec: Object.assign(
          async (input: ExecInput) => {
            const script =
              input.command.kind === "shell" ? input.command.script : input.command.argv.join(" ");

            const failed = script.includes("https://tailscale.com/install.sh");
            let stdout = "";

            // The SDK setup engine queries HOME before running inline setup steps.
            if (script.includes('printf %s "$HOME"')) stdout = "/tmp/fake-addon-home";

            if (script.includes("rex server logs"))
              stdout = "tailnet https listener ready url=https://127.0.0.1:1\n";

            return {
              exitCode: failed ? 3 : 0,
              stdout: new TextEncoder().encode(stdout),
              stderr: new TextEncoder().encode(failed ? "fixture herdr setup failed" : ""),
              truncated: false,
            };
          },
          { finiteStdin: "bytes" as const },
        ),
      };
    },
  }),
  {},
  {},
);
