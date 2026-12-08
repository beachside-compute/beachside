import { afterEach, expect, test, spyOn } from "bun:test";
import { OutcomeUnknownError, WaitAbortedError } from "beachside";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixture, disposeFixtures } from "./offline";
import { TestResources } from "./resources";
import { snapshotRoundtrip } from "../snapshots.test";
import { cleanupOwned } from "./cleanup";
import { LedgerStore } from "../../provider-qualification/ledger";

async function resources(f: Awaited<ReturnType<typeof fixture>>, exerciseMs = 5000) {
  const t = new TestResources(f.connect, f.ledger, "base", "blocked", {
    compute: 3,
    snapshots: 1,
    volumes: 1,
    exerciseMs,
    cleanupMs: 1000,
  });

  await t.open();

  return t;
}

afterEach(disposeFixtures);

const reopen = async () => {};

test("Bun snapshot body retains isolation, fresh execution, reopen and independent owned cleanup", async () => {
  const f = await fixture();
  const t = await resources(f);
  let reopened = 0;

  try {
    await snapshotRoundtrip(t, async (ref) => {
      const client = await f.connect(async () => {
        throw Error("Read-only reopen must not mutate");
      });

      try {
        expect((await (await client.snapshots.get(ref)).inspect()).state).toBe("ready");
        reopened++;
      } finally {
        await client.close();
      }
    });
  } finally {
    await t.close();
  }

  expect(reopened).toBe(1);
  expect(f.calls).toMatchObject({ create: 1, capture: 1, restore: 2, peak: 2 });
  expect([f.boxes.size, f.snapshots.size]).toEqual([0, 0]);
  expect((await f.ledger.read()).cleanup).toBe("confirmed");
});

test.each(["source", "restored", "aliased"] as const)(
  "snapshot body rejects %s filesystem isolation failure and cleans owned resources",
  async (kind) => {
    const f = await fixture({
      dropSourceChange: kind === "source",
      dropRestoredChange: kind === "restored",
      aliasRestoredFilesystem: kind === "aliased",
    });

    const t = await resources(f);

    try {
      await expect(snapshotRoundtrip(t, reopen)).rejects.toThrow();
    } finally {
      await t.close();
    }

    expect([f.boxes.size, f.snapshots.size]).toEqual([0, 0]);
  },
);

test("snapshot setup failure retains its creator reference for explicit reconciliation", async () => {
  const f = await fixture({ failCreate: true });
  const t = await resources(f);
  await expect(snapshotRoundtrip(t, reopen)).rejects.toThrow();
  await expect(t.close()).rejects.toThrow("unresolved");
  expect((await f.ledger.read()).stateMutations?.some((entry) => entry.creation)).toBe(true);
  expect(f.calls.create).toBe(1);
});

test("teardown failure remains unsuccessful and durably blocks same-provider admission", async () => {
  const f = await fixture({ failDelete: true });
  const t = await resources(f);
  await t.create("snapshot/source");
  await expect(t.close()).rejects.toThrow("unresolved");
  expect((await f.ledger.read()).cleanup).toBe("unresolved");
  await expect(f.ledger.requirePreviousCleanup("daytona")).rejects.toThrow("unresolved");
});

test("exercise cancellation cannot authorize late allocation and cleanup has its own signal", async () => {
  const f = await fixture();
  const t = await resources(f);
  await t.create("snapshot/source");
  t.controller.abort("Bun timeout");
  await expect(t.create("late")).rejects.toThrow();
  await t.close();
  expect(f.calls.create).toBe(1);
  expect(f.boxes.size).toBe(0);
});

test("unknown snapshot capture preserves source evidence and never repeats creation during cleanup", async () => {
  const f = await fixture({ loseCapture: true });
  const t = await resources(f);
  await expect(snapshotRoundtrip(t, reopen)).rejects.toThrow();
  await expect(t.close()).rejects.toThrow("unresolved");
  const client = await f.connect((reference) => f.ledger.saveStateReference(reference));

  try {
    await expect(cleanupOwned(client, f.ledger, 1000)).rejects.toThrow("unresolved");
  } finally {
    await client.close();
  }

  expect(f.calls.capture).toBe(1);
  expect(f.boxes.size).toBe(1);
});

test.each(["snapshot", "failed-snapshot", "volume"] as const)(
  "compact %s acknowledged custody stays owned after a lost result",
  async (compactCustody) => {
    const f = await fixture({ compactCustody });
    const t = await resources(f);

    if (compactCustody === "volume") await expect(t.volume()).rejects.toThrow();
    else await expect(snapshotRoundtrip(t, reopen)).rejects.toThrow();
    // The original body failed, but acknowledged partial identities permit owned teardown.
    await t.close();
    const state = await f.ledger.read();
    expect(state.stateMutations?.some((entry) => !!entry.resource)).toBe(true);
    expect(f.calls.capture + f.calls.volumeCreate).toBe(1);
  },
);

test("fixture checkpoint failure prevents native allocation", async () => {
  const f = await fixture({ checkpointFailure: true });
  const t = await resources(f);
  await expect(t.create("snapshot/source")).rejects.toThrow();
  await expect(t.close()).rejects.toThrow();
  expect(f.calls.create).toBe(0);
});

test("unsupported restore fails before allocating compute or capture", async () => {
  const f = await fixture({ restoreUnsupported: true });
  const t = await resources(f);

  try {
    await expect(snapshotRoundtrip(t, reopen)).rejects.toThrow("Immutable restore unavailable");
  } finally {
    await t.close();
  }

  expect(f.calls).toMatchObject({ create: 0, capture: 0, restore: 0 });
});

test("stopped source profile fails before snapshot capture", async () => {
  const f = await fixture({ stoppedSource: true });
  const t = await resources(f);

  try {
    await expect(snapshotRoundtrip(t, reopen)).rejects.toThrow();
  } finally {
    await t.close();
  }

  expect(f.calls.capture).toBe(0);
  expect(f.boxes.size).toBe(0);
});

test("filesystem clone cannot satisfy RAM nonce/counter assertions", async () => {
  const f = await fixture({ memory: true });
  const t = await resources(f);

  try {
    await expect(snapshotRoundtrip(t, reopen)).rejects.toThrow();
  } finally {
    await t.close();
  }

  expect(f.calls.capture).toBe(1);
});

test("per-fixture compute and concurrency limits remain pre-dispatch checks", async () => {
  const f = await fixture();
  const t = await resources(f);

  try {
    await t.create("one");
    await t.create("two");
    await expect(t.create("three")).rejects.toThrow("budget");
  } finally {
    await t.close();
  }

  expect(f.calls.create).toBe(2);
  expect(f.boxes.size).toBe(0);
});

test("actual Bun test timeout still runs bounded owned cleanup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "beachside-bun-timeout-"));
  const child = join(directory, "timeout.test.ts");
  const summary = join(directory, "summary.json");
  const resourcesPath = fileURLToPath(new URL("./resources.ts", import.meta.url));
  const fixturePath = fileURLToPath(new URL("./offline.ts", import.meta.url));
  await writeFile(
    child,
    `
import {beforeAll,afterAll,test} from "bun:test";
import {writeFile,access} from "node:fs/promises";
import {dirname,join} from "node:path";
import {TestResources} from ${JSON.stringify(resourcesPath)};
import {fixture} from ${JSON.stringify(fixturePath)};
const f=await fixture();
const t=new TestResources(f.connect,f.ledger,"base","blocked",{compute:1,snapshots:0,volumes:0,exerciseMs:500,cleanupMs:500});
beforeAll(async()=>{
 await t.open();
 await t.create("sandbox/source");
},500);
afterAll(async()=>{
 await t.close();
 let unlocked=false;try{await access(join(dirname(f.ledger.path),".admission.lock"));}catch(error){if(error.code!=="ENOENT")throw error;unlocked=true;}
 await writeFile(${JSON.stringify(summary)},JSON.stringify({cleanup:(await f.ledger.read()).cleanup,boxes:f.boxes.size,unlocked}));
},6000);
test("snapshot-roundtrip",async()=>{await new Promise(()=>{});},20);
`,
  );

  try {
    const childProcess = Bun.spawn(
      [
        process.execPath,
        "test",
        child,
        "--reporter=junit",
        `--reporter-outfile=${join(directory, "junit.xml")}`,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );

    expect(await childProcess.exited).not.toBe(0);
    expect(await readFile(join(directory, "junit.xml"), "utf8")).toContain(
      '<failure type="TimeoutError"',
    );
    expect(JSON.parse(await readFile(summary, "utf8"))).toMatchObject({
      boxes: 0,
      unlocked: true,
      cleanup: "confirmed",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 10000);

test("failed read-only connection and pre-open cancellation allocate nothing and release admission", async () => {
  const f = await fixture();
  let calls = 0;

  const t = new TestResources(
    async () => {
      calls++;
      throw Error("connection failed");
    },
    f.ledger,
    "base",
    "blocked",
    { compute: 1, snapshots: 0, volumes: 0, exerciseMs: 5000, cleanupMs: 1000 },
  );

  try {
    await expect(t.open()).rejects.toThrow("connection failed");
  } finally {
    await t.close();
  }

  expect(calls).toBe(1);
  expect((await f.ledger.read()).cleanup).toBe("not-required");

  const cancelled = new TestResources(f.connect, f.ledger, "base", "blocked", {
    compute: 1,
    snapshots: 0,
    volumes: 0,
    exerciseMs: 5000,
    cleanupMs: 1000,
  });

  cancelled.controller.abort();

  try {
    await expect(cancelled.open()).rejects.toThrow();
  } finally {
    await cancelled.close();
  }

  expect(f.calls.create).toBe(0);
});

test("independent fixtures contend on the shared directory admission lock", async () => {
  const f = await fixture();
  const first = await resources(f);

  const second = new TestResources(f.connect, f.ledger, "base", "blocked", {
    compute: 1,
    snapshots: 0,
    volumes: 0,
    exerciseMs: 5000,
    cleanupMs: 1000,
  });

  try {
    await expect(second.open()).rejects.toMatchObject({ code: "EEXIST" });
  } finally {
    await second.close();
    await first.close();
  }
});

for (const option of ["partialReferenceCapture", "pendingNativeCapture"] as const)
  test(`snapshot ${option} retains partial custody through failed body and explicit cleanup`, async () => {
    const f = await fixture({ [option]: true });
    const t = await resources(f);
    await expect(snapshotRoundtrip(t, async () => {})).rejects.toThrow();

    if (option === "pendingNativeCapture") {
      await expect(t.close()).rejects.toThrow();
      expect(f.boxes.size).toBe(1);
      expect((await f.ledger.read()).cleanup).toBe("unresolved");
    } else {
      await t.close();
      expect(f.boxes.size).toBe(0);
      expect(f.snapshots.size).toBe(0);
      expect((await f.ledger.read()).cleanup).toBe("confirmed");
    }

    expect(f.calls.capture).toBe(1);
  });

test("failed snapshot reopen preserves profile metadata and cleans owned resources", async () => {
  const f = await fixture();
  const t = await resources(f);
  let observed: import("@beachside/adapter").SnapshotProfile | undefined;

  try {
    await expect(
      snapshotRoundtrip(
        t,
        async () => {
          throw Error("reopen failure");
        },
        "/tmp/profile.bin",
        (profile) => {
          observed = profile;
        },
      ),
    ).rejects.toThrow("reopen failure");
  } finally {
    await t.close();
  }

  expect(observed).toMatchObject({
    preserve: "filesystem",
    restoreExecution: "fresh",
    sourceAfter: "unchanged",
  });
  expect([f.boxes.size, f.snapshots.size]).toEqual([0, 0]);
  expect(f.calls.restore).toBe(1);
});

test("zero-volume fixtures reject volume creators before native dispatch", async () => {
  const f = await fixture();

  const t = new TestResources(f.connect, f.ledger, "base", "blocked", {
    compute: 1,
    snapshots: 0,
    volumes: 0,
    exerciseMs: 5000,
    cleanupMs: 1000,
  });

  await t.open();

  try {
    await expect(t.volume()).rejects.toThrow("Volume budget exhausted");
  } finally {
    await t.close();
  }

  expect(f.calls.volumeCreate).toBe(0);
  expect((await f.ledger.read()).cleanup).toBe("not-required");
});

test("teardown during admission persistence leaves no pending cleanup or connection", async () => {
  const f = await fixture();
  let entered!: () => void;
  let release!: () => void;

  const admission = new Promise<void>((resolve) => {
    entered = resolve;
  });

  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const update = f.ledger.update.bind(f.ledger);
  let first = true;

  const mock = spyOn(f.ledger, "update").mockImplementation(async (work) => {
    const result = await update(work);

    if (first) {
      first = false;
      entered();
      await gate;
    }

    return result;
  });

  let connections = 0;

  const t = new TestResources(
    async (...args) => {
      connections++;

      return f.connect(...args);
    },
    f.ledger,
    "base",
    "blocked",
    { compute: 1, snapshots: 0, volumes: 0, exerciseMs: 500, cleanupMs: 500 },
  );

  const opening = t.open().catch((error) => error);

  try {
    await admission;
    const closing = t.close();
    release();
    expect(await opening).toBeInstanceOf(Error);
    await closing;
    expect(connections).toBe(0);
    expect((await f.ledger.read()).cleanup).toBe("not-required");
    expect(f.boxes.size).toBe(0);
    await expect(f.ledger.withAdmissionLock(async () => {})).resolves.toBeUndefined();
  } finally {
    release();
    mock.mockRestore();
  }
});

test("uncertain restored compute is retained immediately and cleanup does not need successful restore observation", async () => {
  const f = await fixture({ unknownRestore: true });
  const t = await resources(f);
  const source = await t.create("snapshot/source");
  t.at("snapshot/capture");
  const captured = await t.wait(await source.submitSnapshot());
  t.at("storage/restore");
  const operation = await captured.snapshot.submitRestore({ networkPolicy: "blocked" });
  await expect(t.wait(operation)).rejects.toMatchObject({
    code: "OUTCOME_UNKNOWN",
    outcome: { sandbox: { nativeId: "box_2" } },
  });
  const before = await f.ledger.read();
  expect(before.stateMutations?.find((entry) => entry.role === "storage/restore")?.sandboxId).toBe(
    "box_2",
  );
  expect(before.stateObservations?.[operation.reference.submissionId]).toMatchObject({
    kind: "snapshot_restore",
    sandbox: { nativeId: "box_2" },
  });
  await t.close();
  expect(f.boxes.size).toBe(0);
  expect(f.snapshots.size).toBe(0);
  expect((await f.ledger.read()).cleanup).toBe("confirmed");
  expect(f.calls.restore).toBe(1);
});

test("partial create keeps acknowledged compute custody and cleans it without replaying setup", async () => {
  const f = await fixture({ partialCreate: true });
  const t = await resources(f);
  await expect(t.create("sandbox/source")).rejects.toMatchObject({
    code: "OUTCOME_UNKNOWN",
    outcome: {
      kind: "create",
      status: "partial",
      sandbox: { nativeId: "box_1" },
      setup: { expiry: "unconfirmed", readiness: "unconfirmed" },
    },
  });
  const before = await f.ledger.read();
  const entry = before.stateMutations?.find((value) => value.role === "sandbox/source");
  expect(entry?.sandboxId).toBe("box_1");
  expect(Object.values(before.stateObservations ?? {})).toContainEqual(
    expect.objectContaining({
      kind: "create",
      sandbox: expect.objectContaining({ nativeId: "box_1" }),
    }),
  );
  await t.close();
  expect(f.calls.create).toBe(1);
  expect(f.calls.destroy).toBe(1);
  expect(f.boxes.size).toBe(0);
  expect((await f.ledger.read()).cleanup).toBe("confirmed");
});

test("initial OCI provenance stays borrowed without granting image build or deletion ownership", async () => {
  const f = await fixture();
  const ledger = new LedgerStore(dirname(f.ledger.path), crypto.randomUUID());

  const t = new TestResources(
    f.connect,
    ledger,
    "ubuntu:24.04",
    "blocked",
    {
      compute: 1,
      snapshots: 0,
      volumes: 0,
      exerciseMs: 5000,
      cleanupMs: 1000,
    },
    {
      provider: "daytona",
      connection: undefined,
      image: { kind: "borrowed-oci", class: "oci" },
    },
  );

  try {
    await t.open();
    expect((await ledger.read()).image).toEqual({ kind: "borrowed-oci", class: "oci" });
  } finally {
    await t.close();
  }

  expect(f.calls.create).toBe(0);
  expect((await ledger.read()).cleanup).toBe("not-required");
});

test("cleanupOwned destroys partial-create sandbox recovered from OutcomeUnknownError without prior sandboxId", async () => {
  const f = await fixture({ partialCreate: true });
  const t = await resources(f);
  let capturedError: OutcomeUnknownError | undefined;

  try {
    await t.create("sandbox/source");
  } catch (error) {
    if (error instanceof OutcomeUnknownError) capturedError = error;
  }

  expect(capturedError?.outcome?.kind).toBe("create");
  await f.ledger.update((state) => ({
    ...state,
    stateMutations: state.stateMutations?.map((entry) =>
      entry.role === "sandbox/source" ? { ...entry, sandboxId: undefined } : entry,
    ),
  }));

  const client = await f.connect((reference) => f.ledger.saveStateReference(reference));
  const originalRecover = client.recover.bind(client);

  spyOn(client, "recover").mockImplementation(async (reference) => {
    const op = await originalRecover(reference);

    if (reference.kind === "create")
      spyOn(op, "wait").mockImplementation(async () => {
        throw new OutcomeUnknownError(reference, "partial create", capturedError!.outcome);
      });

    return op;
  });

  try {
    await cleanupOwned(client, f.ledger, 1000);
    expect(f.calls.create).toBe(1);
    expect(f.calls.destroy).toBe(1);
    expect(f.boxes.size).toBe(0);
    expect((await f.ledger.read()).cleanup).toBe("confirmed");
  } finally {
    await client.close();
    await t.close();
  }
});

test("cleanupOwned destroys known sandbox on WaitAbortedError partial outcome while keeping cleanup unresolved", async () => {
  const f = await fixture({ partialCreate: true });
  const t = await resources(f);
  let capturedError: OutcomeUnknownError | undefined;

  try {
    await t.create("sandbox/source");
  } catch (error) {
    if (error instanceof OutcomeUnknownError) capturedError = error;
  }

  expect(capturedError?.outcome?.kind).toBe("create");
  await f.ledger.update((state) => ({
    ...state,
    stateMutations: state.stateMutations?.map((entry) =>
      entry.role === "sandbox/source" ? { ...entry, sandboxId: undefined } : entry,
    ),
  }));

  const client = await f.connect((reference) => f.ledger.saveStateReference(reference));
  const originalRecover = client.recover.bind(client);
  let intercepted = false;

  spyOn(client, "recover").mockImplementation(async (reference) => {
    const op = await originalRecover(reference);

    if (!intercepted && reference.kind === "create") {
      intercepted = true;
      spyOn(op, "wait").mockImplementation(async () => {
        throw new WaitAbortedError(reference, "timeout", capturedError!.outcome);
      });
    }

    return op;
  });

  try {
    await expect(cleanupOwned(client, f.ledger, 1000)).rejects.toThrow("unresolved");
    expect(f.calls.destroy).toBe(1);
    expect(f.boxes.size).toBe(0);
    expect((await f.ledger.read()).cleanup).toBe("unresolved");
  } finally {
    await client.close();
    await t.close();
  }
});

test("cleanupOwned confirms pending creator from a matching destroy receipt for token.id", async () => {
  const f = await fixture();
  const t = await resources(f);
  const box = await t.create("sandbox/source");
  await t.destroy("sandbox/source");

  // Simulate a ledger where the creator lost sandboxId and cleanup confirmation,
  // while the matching destroy receipt for token.id is present.
  await f.ledger.update((state) => ({
    ...state,
    cleanup: "pending",
    stateMutations: state.stateMutations?.map((entry) =>
      entry.role === "sandbox/source"
        ? {
            ...entry,
            sandboxId: undefined,
            cleanup: "pending",
            reference: Object.assign({}, entry.reference, { token: { id: box.id } }),
          }
        : entry,
    ),
  }));

  const client = await f.connect((reference) => f.ledger.saveStateReference(reference));
  const originalRecover = client.recover.bind(client);
  let creatorRecovered = false;

  spyOn(client, "recover").mockImplementation(async (reference) => {
    if (reference.kind === "create") creatorRecovered = true;
    const op = await originalRecover(reference);

    if (op.kind === "destroy")
      spyOn(op, "wait").mockImplementation(async () => ({
        computeStopped: true,
        retainedResources: [],
        retainedVolumes: [],
      }));

    return op;
  });

  try {
    await cleanupOwned(client, f.ledger, 1000);
    expect(creatorRecovered).toBe(false);
    const final = await f.ledger.read();
    expect(final.cleanup).toBe("confirmed");
    expect(final.stateMutations?.find((entry) => entry.role === "sandbox/source")).toMatchObject({
      sandboxId: box.id,
      cleanup: "confirmed",
    });
  } finally {
    await client.close();
    await t.close();
  }
});

test("cleanupOwned keeps cleanup unresolved when a matching destroy receipt does not confirm computeStopped", async () => {
  const f = await fixture();
  const t = await resources(f);
  const box = await t.create("sandbox/source");
  await t.destroy("sandbox/source");

  await f.ledger.update((state) => ({
    ...state,
    cleanup: "pending",
    stateMutations: state.stateMutations?.map((entry) =>
      entry.role === "sandbox/source"
        ? {
            ...entry,
            sandboxId: undefined,
            cleanup: "pending",
            reference: Object.assign({}, entry.reference, { token: { id: box.id } }),
          }
        : entry,
    ),
  }));

  const client = await f.connect((reference) => f.ledger.saveStateReference(reference));
  const originalRecover = client.recover.bind(client);
  let creatorWaited = false;

  spyOn(client, "recover").mockImplementation(async (reference) => {
    const op = await originalRecover(reference);

    if (op.kind === "create")
      spyOn(op, "wait").mockImplementation(async () => {
        creatorWaited = true;

        throw new Error("Creator should not be re-observed");
      });

    if (op.kind === "destroy")
      spyOn(op, "wait").mockImplementation(async () => ({
        computeStopped: false,
        retainedResources: [],
        retainedVolumes: [],
      }));

    return op;
  });

  try {
    await expect(cleanupOwned(client, f.ledger, 1000)).rejects.toThrow("unresolved");
    expect(creatorWaited).toBe(false);
    const final = await f.ledger.read();
    expect(final.cleanup).toBe("unresolved");
    expect(final.stateMutations?.find((entry) => entry.role === "sandbox/source")).toMatchObject({
      sandboxId: box.id,
      cleanup: "pending",
    });
  } finally {
    await client.close();
    await expect(t.close()).rejects.toThrow("unresolved");
  }
});
