import { z } from "zod";
import { afterEach, expect, test } from "bun:test";
import { status } from "@grpc/grpc-js";
import { AdapterError } from "@beachside/adapter";
import { adapterSuite, snapshotSuite } from "@beachside/adapter/testing";
import { Beachside, OutcomeUnknownError, Preserve, secret } from "beachside";
import { createBoxdAdapter } from "./adapter";
import { expectRejection } from "./expect-rejection.test-support";
import { boxdFixture, userCommand } from "./fixture.test-support";
import { regionTarget, type CallContext } from "./transport";

const fixtures: Awaited<ReturnType<typeof boxdFixture>>[] = [];

/** Answers filesystem helper calls the way a shell without `python3` does: exit 127. */
function helperMissing<T>(ctx: CallContext, action: () => Promise<T>): () => Promise<T> {
  if (!(ctx.cancelOnAbort && ctx.maxBytes === 524288)) return action;

  return () => {
    ctx.confirmedExit = 127;

    // SAFETY: helper calls resolve to the exec result the adapter reads, here a shell's 127.
    return Promise.resolve({
      stdout: new Uint8Array(),
      stderr: new TextEncoder().encode("sh: 1: python3: not found"),
      exitCode: 127,
      success: false,
    } as never);
  };
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.close();
});

async function setup() {
  const fixture = await boxdFixture();
  fixtures.push(fixture);
  const adapter = createBoxdAdapter(fixture.factory);

  const connect = () =>
    Beachside.connect({
      adapter,
      config: { org: "main", networkPolicy: "internet" },
      credentials: { apiKey: "fixture-main" },
    });

  return { fixture, adapter, connect };
}

test("boxd setup offers blocked and internet egress and takes the network once, under either name", async () => {
  const { adapter } = await setup();

  for (const config of [
    { org: "main" },
    { org: "main", network: "internet" },
    { org: "main", networkPolicy: "internet" },
  ] as const) {
    const client = await Beachside.connect({
      adapter,
      config,
      credentials: { apiKey: "fixture-main" },
    });

    try {
      expect((await client.capabilities()).network).toEqual(["blocked", "internet"]);
    } finally {
      await client.close();
    }
  }

  for (const config of [
    { org: "main", network: "internet", networkPolicy: "internet" },
    { org: "main", network: "allowlist" },
  ])
    (
      await expectRejection(
        // SAFETY: Invalid setups are the point; the adapter must refuse them at connect.
        Beachside.connect({
          adapter,
          config: config as never,
          credentials: { apiKey: "fixture-main" },
        }),
      )
    ).toMatchObject({ code: "INVALID_ARGUMENT" });
});

test("boxd brokered secrets are private unattached secrets the machine spec lists, removed on destroy", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();
  const KEY = "CANARY-boxd-model-key";

  try {
    expect((await client.capabilities()).secrets?.brokered).toMatchObject({
      delivery: "placeholder",
      basicAuth: false,
    });

    const box = await client.sandboxes.create({
      env: { MODE: "x", OPENAI_API_KEY: secret(KEY, { for: "openai" }) },
      labels: { team: "a" },
    });

    expect([...fixture.vars.values()]).toEqual([
      {
        name: "OPENAI_API_KEY",
        scope: "private-unattached",
        value: KEY,
        domains: ["api.openai.com"],
      },
    ]);

    const created = fixture.calls.find((call) => call.method === "CreateVm");
    expect(created?.request).toMatchObject({
      imageRef: "",
      spec: { isolated: true, secrets: ["OPENAI_API_KEY"], labels: { team: "a" } },
    });
    expect(JSON.stringify(created?.request)).not.toContain(KEY);

    // Basic auth carries the placeholder encoded, so the github preset is refused up front.
    await expect(
      client.sandboxes.create({ env: { GH_TOKEN: secret(KEY, { for: "github" }) } }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });

    await box.destroy();
    expect(fixture.vars.size).toBe(0);
  } finally {
    await client.close();
  }
});

test("a key fenced to a non-default team org creates and reopens machines in that org", async () => {
  const { fixture, adapter } = await setup();

  const client = await Beachside.connect({
    adapter,
    config: { org: "team", networkPolicy: "internet" },
    credentials: { apiKey: "fixture-team" },
  });

  try {
    expect(client.scope.authority).toEqual({ kind: "org", id: "org-team" });
    const box = await client.sandboxes.create();
    expect(
      fixture.calls.filter((call) => call.method === "CreateVm").at(-1)?.request,
    ).toMatchObject({ org: "team" });
    expect((await client.sandboxes.get(box.reference!)).id).toBe(box.id);
    await box.destroy();
  } finally {
    await client.close();
  }
});

test("boxd resources pick the smallest size class and inspect reports the real size", async () => {
  const { fixture, adapter } = await setup();

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", network: "internet", resources: { vcpus: 3, memoryMiB: 4096 } },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    const box = await client.sandboxes.create();
    expect(
      fixture.calls.filter((call) => call.method === "CreateVm").at(-1)?.request,
    ).toMatchObject({ config: { vcpu: 4 } });
    expect((await box.inspect()).resources).toEqual({
      status: "known",
      value: { vcpus: 4, memoryMiB: 16384 },
    });
    await box.destroy();
  } finally {
    await client.close();
  }

  const before = fixture.calls.length;
  (
    await expectRejection(
      Beachside.connect({
        adapter,
        config: { org: "main", network: "internet", resources: { memoryMiB: 65536 } },
        credentials: { apiKey: "fixture-main" },
      }),
    )
  ).toMatchObject({
    code: "UNSUPPORTED",
    message: expect.stringContaining("largest is 8 vCPU / 32768 MiB"),
  });
  expect(fixture.calls).toHaveLength(before);

  (
    await expectRejection(
      Beachside.connect({
        adapter,
        config: { org: "main", network: "internet", size: 2, resources: { vcpus: 2 } },
        credentials: { apiKey: "fixture-main" },
      }),
    )
  ).toMatchObject({ code: "INVALID_ARGUMENT" });
});

test("native token exchange accepts user_id and additive response fields", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    expect(fixture.calls.filter((call) => call.method === "Whoami")).toHaveLength(1);
    expect(fixture.effects.create).toBe(0);
  } finally {
    await client.close();
  }
});

test.each([
  "missing-token",
  "invalid-token",
  "empty-token",
  "missing-expiry",
  "invalid-expiry",
  "nonpositive-expiry",
  "expired-token",
] as const)("native token exchange rejects %s before authenticated RPCs", async (fault) => {
  const { fixture, connect } = await setup();

  const envelope: Parameters<typeof fixture.tokenResponse>[0] = {
    token: "fixture-main",
    expires_at: Date.now() / 1000 + 3600,
    user_id: "user-fixture",
    future_field: true,
  };

  switch (fault) {
    case "missing-token":
      delete envelope.token;
      break;
    case "invalid-token":
      envelope.token = 123;
      break;
    case "empty-token":
      envelope.token = "";
      break;
    case "missing-expiry":
      delete envelope.expires_at;
      break;
    case "invalid-expiry":
      envelope.expires_at = "later";
      break;
    case "nonpositive-expiry":
      envelope.expires_at = 0;
      break;
    case "expired-token":
      envelope.expires_at = Date.now() / 1000 - 60;
      break;
  }

  fixture.tokenResponse(envelope);
  await expect(connect()).rejects.toThrow();
  expect(fixture.calls).toHaveLength(0);
  expect(fixture.effects).toEqual({ create: 0, destroy: 0, release: 1 });
});

test("boxd conformance exercises real protobuf RPCs, one-attempt faults and distinct orgs", async () => {
  const { fixture, adapter } = await setup();

  const report = await adapterSuite({
    adapter,
    fixture: {
      config: { org: "main", networkPolicy: "internet" },
      credentials: { apiKey: "fixture-main" },
      alternate: {
        config: { org: "alternate", networkPolicy: "internet" },
        credentials: { apiKey: "fixture-alternate" },
      },
      createInput: { image: { kind: "oci", value: "ubuntu:24.04" }, networkPolicy: "internet" },
      counters: () => ({ ...fixture.effects }),
      loseNextCreateResponse: fixture.loseNextCreateResponse,
      holdNextCreateResponse: fixture.holdNextCreateResponse,
      releaseHeldCreateResponse: fixture.releaseHeldCreateResponse,
      assertNativeRetriesDisabled() {
        expect(fixture.calls.filter((call) => call.method === "CreateVm")).toHaveLength(0);
      },
    },
  });

  expect(report.counters).toEqual({ create: 3, destroy: 1, release: 2 });
  expect(fixture.calls.filter((call) => call.method === "CreateVm")).toHaveLength(3);
});

test("setup default policy and image produce an ordinary create; unmet snapshot requirements reject before effects", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    expect((await client.checkCreate()).status).toBe("supported");
    const box = await client.sandboxes.create();
    expect(fixture.calls.find((call) => call.method === "CreateVm")?.request).toMatchObject({
      imageRef: "ubuntu:24.04",
      org: "main",
      isolated: true,
    });
    // Internet egress leaves the native allowlist empty, so nothing is set after create.
    expect(fixture.calls.some((call) => call.method === "SetVmEgressAllow")).toBe(false);
    (
      await expectRejection(box.snapshot({ requirements: { preserve: "filesystem" } }))
    ).toMatchObject({
      code: "UNSUPPORTED",
    });
    expect(fixture.calls.some((call) => call.method === "CreateSnapshot")).toBe(false);
    expect(fixture.effects.create).toBe(1);
    await box.destroy();
  } finally {
    await client.close();
  }
});

test.each([
  [status.RESOURCE_EXHAUSTED, "CAPACITY"],
  [status.PERMISSION_DENIED, "FORBIDDEN"],
  [status.INVALID_ARGUMENT, "INVALID_ARGUMENT"],
  [status.FAILED_PRECONDITION, "CONFLICT"],
] as const)(
  "boxd create status %i is a clean %s rejection with the native reason",
  async (code, expected) => {
    const { fixture, connect } = await setup();
    const client = await connect();

    try {
      fixture.rejectNextCreate(code, "org machine quota reached\n(fixture-main)");

      const error = await client.sandboxes.create().then(
        () => undefined,
        (failure: Error & { code?: string }) => failure,
      );

      expect(error).toMatchObject({ code: expected });
      expect(error?.message).toContain(
        `boxd rejected sandbox creation (${status[code]}): org machine quota reached ([redacted])`,
      );
      expect(fixture.effects.create).toBe(0);
      expect(fixture.calls.filter((call) => call.method === "CreateVm")).toHaveLength(1);
    } finally {
      await client.close();
    }
  },
);

test("boxd create UNAVAILABLE and oversized-response RESOURCE_EXHAUSTED stay unknown", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    fixture.rejectNextCreate(status.UNAVAILABLE, "connection reset");
    (await expectRejection(client.sandboxes.create())).toMatchObject({ code: "OUTCOME_UNKNOWN" });
    fixture.rejectNextCreate(
      status.RESOURCE_EXHAUSTED,
      "Received message larger than max (9 vs. 4)",
    );
    (await expectRejection(client.sandboxes.create())).toMatchObject({ code: "OUTCOME_UNKNOWN" });
  } finally {
    await client.close();
  }
});

test("byte fidelity, bounded exec collection and raw upload acknowledgement", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const box = await client.sandboxes.create();
    fixture.execFrames([
      { data: Uint8Array.of(0, 255, 128, 3), exitCode: 0 },
      { data: Uint8Array.of(7, 8), exitCode: 0 },
    ]);

    const result = await box.exec({
      command: { kind: "argv", argv: ["printf", "with spaces", "$(false)"] },
      maxOutputBytes: 3,
    });

    expect(result.stdout).toEqual(Uint8Array.of(0, 255, 128));
    expect(result.exitCode).toBe(0);
    expect(result.truncated).toBe(true);
    expect(fixture.calls.filter((call) => call.method === "Exec").at(-1)?.request).toMatchObject({
      command: userCommand("printf 'with spaces' '$(false)'"),
    });
    const bytes = Uint8Array.of(0, 255, 128);
    await box.writeFile("/file", bytes, { overwrite: true });
    expect(await box.readFile("/file")).toEqual(bytes);
    await box.writeFile("/empty", new Uint8Array(), { overwrite: true });
    expect(await box.readFile("/empty")).toEqual(new Uint8Array());
    fixture.uploadCount(0);
    (await expectRejection(box.writeFile("/file", bytes, { overwrite: true }))).toBeInstanceOf(
      OutcomeUnknownError,
    );
    fixture.downloadChunks([Uint8Array.of(0, 255), Uint8Array.of(128), Uint8Array.of(3, 7)]);
    expect(await box.readFile("/file")).toEqual(Uint8Array.of(0, 255, 128, 3, 7));
    fixture.downloadChunks([new Uint8Array(700000), new Uint8Array(700000)]);
    (await expectRejection(box.readFile("/file"))).toMatchObject({ code: "CAPACITY" });
    await box.destroy();
  } finally {
    await client.close();
  }
});

test("independent block disks mount exclusively, survive destroy and can be explicitly deleted", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const volume = await client.volumes.create({ name: "workspace" });
    expect((await volume.inspect()).filesystem).toBe("block-backed");
    const box = await client.sandboxes.create({ mounts: [volume.at("/workspace")] });
    (await expectRejection(volume.delete())).toMatchObject({ code: "CONFLICT" });
    (
      await expectRejection(client.sandboxes.create({ mounts: [volume.at("/other")] }))
    ).toMatchObject({
      code: "CONFLICT",
    });
    expect(fixture.effects.create).toBe(1);
    (await expectRejection(box.destroy())).toMatchObject({ code: "UNSUPPORTED" });
    const cleanup = await box.destroy({ storage: "allow-unconfirmed" });
    expect(cleanup.retainedResources).toContain(volume.reference.nativeId);

    // The writable disk is flushed and frozen before the machine is deleted.
    const freeze = fixture.calls.findIndex(
      (call) => call.method === "Exec" && JSON.stringify(call.request).includes("fsfreeze"),
    );

    expect(freeze).toBeGreaterThan(-1);
    expect(JSON.stringify(fixture.calls[freeze]?.request)).toContain("/workspace");
    expect(fixture.calls.findIndex((call) => call.method === "DestroyVm")).toBeGreaterThan(freeze);
    expect((await volume.inspect()).state).toBe("ready");
    await volume.delete();
    expect(fixture.disks.size).toBe(0);
  } finally {
    await client.close();
  }
});

test("boxd expiry comes from lifecycle, the deprecated top-level key or a per-create override", async () => {
  const { fixture, adapter } = await setup();

  // boxd writes the timer together with the machine.
  const expiries = () =>
    fixture.calls
      .filter((call) => call.method === "CreateVm")
      .map((call) => z.object({ deleteAfterSecs: z.number() }).parse(call.request).deleteAfterSecs);

  for (const [setup, expected] of [
    [{}, 900],
    [{ lifecycle: { lifetimeSeconds: 3600 } }, 3600],
    [{ lifetimeSeconds: 600 }, 600],
  ] as const) {
    const client = await Beachside.connect({
      adapter,
      config: { org: "main", network: "internet", ...setup },
      credentials: { apiKey: "fixture-main" },
    });

    try {
      await (await client.sandboxes.create()).destroy();
      expect(expiries().at(-1)).toBe(expected);
    } finally {
      await client.close();
    }
  }

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", network: "internet" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    await (await client.sandboxes.create({ lifecycle: { lifetimeSeconds: 7200 } })).destroy();
    expect(expiries().at(-1)).toBe(7200);
    // Under a minute rounds up; inspect reports the real deadline.
    await (await client.sandboxes.create({ lifecycle: { lifetimeSeconds: 10 } })).destroy();
    expect(expiries().at(-1)).toBe(60);
  } finally {
    await client.close();
  }

  (
    await expectRejection(
      Beachside.connect({
        adapter,
        config: {
          org: "main",
          network: "internet",
          lifetimeSeconds: 600,
          lifecycle: { lifetimeSeconds: 600 },
        },
        credentials: { apiKey: "fixture-main" },
      }),
    )
  ).toMatchObject({ code: "INVALID_ARGUMENT" });
});

test("boxd idle sleep hibernates or stands by, wakes on request and can skip expiry", async () => {
  const { fixture, adapter } = await setup();

  const hibernating = await Beachside.connect({
    adapter,
    config: { org: "main", network: "internet", idle: { ignoreOutbound: true } },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    expect((await hibernating.capabilities()).idle).toEqual({
      seconds: { minSeconds: 1, maxSeconds: Number.MAX_SAFE_INTEGER },
      wakeOnRequest: true,
      activity: ["inbound", "calls"],
      timer: "idle",
    });

    const box = await hibernating.sandboxes.create({
      lifecycle: { lifetimeSeconds: null, idleSeconds: 30, wakeOnRequest: true },
    });

    const machine = fixture.machines.get(box.id);

    // Under a minute rounds up; boxd's standby stays off, so the machine hibernates.
    expect(machine).toMatchObject({
      autoSuspendTimeoutSecs: 0,
      autoHibernateTimeoutSecs: 60,
      idleIgnoreOutbound: true,
      deleteAtMs: 0,
    });
    expect((await box.inspect()).idleStop).toEqual({
      status: "known",
      value: {
        seconds: 60,
        action: "suspend",
        wakesOnRequest: true,
        activity: ["inbound", "calls"],
      },
    });
    await box.destroy();
  } finally {
    await hibernating.close();
  }

  const standby = await Beachside.connect({
    adapter,
    config: { org: "main", network: "internet", sleep: "standby", lifecycle: { idleSeconds: 300 } },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    // Without ignoreOutbound the org default decides, so only inbound traffic is promised.
    expect((await standby.capabilities()).idle?.activity).toEqual(["inbound", "calls"]);
    const box = await standby.sandboxes.create();
    expect(fixture.machines.get(box.id)).toMatchObject({
      autoSuspendTimeoutSecs: 300,
      autoHibernateTimeoutSecs: 14_700,
    });
    expect(fixture.machines.get(box.id)?.deleteAtMs).toBeGreaterThan(Date.now());
    await box.destroy();
  } finally {
    await standby.close();
  }
});

test("fresh credentials reopen saved references; warm lifecycle and renewal report native effects", async () => {
  const { connect } = await setup();
  let client = await connect();

  try {
    const box = await client.sandboxes.create();
    const reference = JSON.parse(JSON.stringify(box.reference));
    await client.close();
    client = await connect();
    const reopened = await client.sandboxes.get(reference);
    expect((await reopened.suspend()).connections).toBe("preserved");
    expect((await reopened.inspect()).state).toBe("suspended");
    const resume = await reopened.resume();
    expect(resume.execution).toBe("resumed");
    expect(resume.connections).toBe("preserved");
    expect((await reopened.renew({ forSeconds: 61 })).observation?.expires.status).toBe("known");
    // boxd documents no maximum lifetime, so the adapter adds none.
    expect((await reopened.renew({ forSeconds: 604_800 })).requested).toEqual({
      forSeconds: 604_800,
    });
    expect((await reopened.capabilities()).lifecycle?.renew).not.toHaveProperty("value.maxSeconds");
    await reopened.destroy();
  } finally {
    await client.close();
  }
});

test("a create whose SDK follow-up fails once is read back and verified, not left partial", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  fixture.ignoreCreateTimers();
  fixture.failNextExpiry();
  const box = await client.sandboxes.create();

  expect(fixture.effects.create).toBe(1);
  expect(fixture.machines.get(box.id)?.deleteAtMs).toBeGreaterThan(Date.now());
});

test("expiry failure preserves an acknowledged UUID and observation never creates again or extends a lifetime", async () => {
  const { fixture } = await setup();
  const refs: unknown[] = [];

  const client = await Beachside.connect({
    adapter: createBoxdAdapter(fixture.factory),
    config: { org: "main", networkPolicy: "internet" },
    credentials: { apiKey: "fixture-main" },
    onReference: (ref) => {
      refs.push(ref);
    },
  });

  try {
    fixture.ignoreCreateTimers();
    fixture.failExpiry();
    const operation = await client.sandboxes.submitCreate();
    const before = fixture.calls.filter((call) => call.method === "SetDeleteAfter").length;
    expect(JSON.stringify(refs)).toContain([...fixture.machines.keys()][0]);
    let saved: import("@beachside/adapter").ResourceReference<"sandbox"> | undefined;

    try {
      await operation.observe();
      throw Error("Expected unconfirmed setup");
    } catch (error) {
      expect(error).toMatchObject({
        code: "OUTCOME_UNKNOWN",
        outcome: {
          kind: "create",
          status: "partial",
          sandbox: { nativeId: [...fixture.machines.keys()][0] },
        },
      });

      if (error instanceof OutcomeUnknownError) {
        const outcome = (await import("@beachside/adapter")).OperationOutcome.parse(error.outcome);

        if (outcome.kind === "create") saved = outcome.sandbox;
      }
    }

    const readsBefore = fixture.calls.filter((call) => call.method === "GetVm").length;
    const probesBefore = fixture.calls.filter((call) => call.method === "Exec").length;

    (await expectRejection((await client.recover(operation.reference)).observe())).toMatchObject({
      code: "OUTCOME_UNKNOWN",
      outcome: { kind: "create", status: "partial", sandbox: saved },
    });
    expect(fixture.calls.filter((call) => call.method === "GetVm")).toHaveLength(readsBefore + 1);
    fixture.failNextGet();
    (await expectRejection((await client.recover(operation.reference)).observe())).toMatchObject({
      code: "OUTCOME_UNKNOWN",
      outcome: { kind: "create", status: "partial", sandbox: saved },
    });
    expect(fixture.calls.filter((call) => call.method === "GetVm")).toHaveLength(readsBefore + 2);
    expect(fixture.calls.filter((call) => call.method === "Exec")).toHaveLength(probesBefore);
    expect(fixture.effects.create).toBe(1);
    // Observation only installs a lifetime on a machine that has none (the read that failed made
    // no attempt); it never extends one.
    expect(fixture.calls.filter((call) => call.method === "SetDeleteAfter")).toHaveLength(
      before + 1,
    );
    fixture.failExpiry(false);

    if (!saved) throw Error("Known sandbox reference missing");
    const known = await client.sandboxes.get(saved);
    expect((await known.inspect()).state).toBe("running");
    await known.destroy();
    expect(fixture.effects.create).toBe(1);
    expect(fixture.calls.filter((call) => call.method === "SetDeleteAfter")).toHaveLength(
      before + 1,
    );
  } finally {
    await client.close();
  }
});

test("foreign native orgs and truncated directories fail rather than fabricating safe observations", async () => {
  const { fixture } = await setup();

  // An image without Python: the listing falls back to boxd's native one.
  const adapter = createBoxdAdapter((key) => {
    const native = fixture.factory(key);

    return { ...native, run: (ctx, action) => native.run(ctx, helperMissing(ctx, action)) };
  });

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", networkPolicy: "internet" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    const box = await client.sandboxes.create();
    fixture.truncateListing();
    (await expectRejection(box.readDirectory("/"))).toMatchObject({ code: "OUTPUT_CAPACITY" });
    fixture.badOrg();
    (await expectRejection(box.inspect())).toMatchObject({ code: "CONFLICT" });
  } finally {
    await client.close();
  }
});

test("native exec without an exit receipt is unknown", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const box = await client.sandboxes.create();
    fixture.omitExit();
    (
      await expectRejection(
        box.exec({ command: { kind: "argv", argv: ["true"] }, deadlineSeconds: 1 }),
      )
    ).toBeInstanceOf(OutcomeUnknownError);
    await box.destroy();
  } finally {
    await client.close();
  }
});

test("native empty final exec frame confirms a zero exit without output", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const box = await client.sandboxes.create();
    fixture.execFrames([]);

    const result = await box.exec({
      command: { kind: "argv", argv: ["true"] },
      deadlineSeconds: 1,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toEqual(new Uint8Array());
    expect(result.stderr).toEqual(new Uint8Array());
    await box.destroy();
  } finally {
    await client.close();
  }
});

test("checkpoint failure exposes the known sandbox and stops before expiry installation", async () => {
  const { fixture, adapter } = await setup();

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", networkPolicy: "internet" },
    credentials: { apiKey: "fixture-main" },
    onReference(ref) {
      if (ref.token !== undefined) throw Error("storage unavailable");
    },
  });

  try {
    let saved: import("@beachside/adapter").ResourceReference<"sandbox"> | undefined;

    try {
      await client.sandboxes.create();
      throw Error("Expected persistence failure");
    } catch (error) {
      expect(error).toMatchObject({
        code: "REFERENCE_SAVE_FAILED",
        outcome: {
          kind: "create",
          status: "partial",
          setup: { expiry: "unconfirmed", readiness: "unconfirmed" },
        },
      });

      if (error instanceof Error && "outcome" in error) {
        const outcome = (await import("@beachside/adapter")).OperationOutcome.parse(error.outcome);

        if (outcome.kind === "create") saved = outcome.sandbox;
      }
    }

    expect(saved?.nativeId).toBe([...fixture.machines.keys()][0]);
    expect(fixture.calls.some((call) => call.method === "SetDeleteAfter")).toBe(false);

    // Reopen with a fresh persistence path; cleanup uses the normal SDK handle.
    const fresh = await Beachside.connect({
      adapter,
      config: { org: "main", networkPolicy: "internet" },
      credentials: { apiKey: "fixture-main" },
    });

    try {
      if (!saved) throw Error("Known sandbox reference missing");
      await (await fresh.sandboxes.get(saved)).destroy();
    } finally {
      await fresh.close();
    }
  } finally {
    await client.close();
  }
});

test.each(["unavailable", "wrong-org", "wrong-id"] as const)(
  "create metadata %s preserves the acknowledged identity before further effects",
  async (fault) => {
    const { fixture, connect } = await setup();
    const client = await connect();

    try {
      if (fault === "unavailable") fixture.failNextGet();
      else if (fault === "wrong-org") fixture.badOrg();
      else fixture.wrongGetId();
      let saved: import("@beachside/adapter").ResourceReference<"sandbox"> | undefined;

      try {
        await client.sandboxes.create();
        throw Error("Expected unconfirmed setup");
      } catch (error) {
        expect(error).toBeInstanceOf(OutcomeUnknownError);

        if (error instanceof OutcomeUnknownError) {
          const outcome = (await import("@beachside/adapter")).OperationOutcome.parse(
            error.outcome,
          );

          if (outcome.kind === "create") saved = outcome.sandbox;
        }
      }

      expect(saved?.nativeId).toBe([...fixture.machines.keys()][0]);
      expect(fixture.effects.create).toBe(1);
      expect(fixture.calls.some((call) => call.method === "SetDeleteAfter")).toBe(false);
      expect(fixture.calls.some((call) => call.method === "Exec")).toBe(false);
      fixture.badOrg(false);
      fixture.wrongGetId(false);

      if (!saved) throw Error("Known sandbox reference missing");
      await (await client.sandboxes.get(saved)).destroy();
    } finally {
      await client.close();
    }
  },
);

test("confirmed pause and wake acknowledgements survive failed observations without replay", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const box = await client.sandboxes.create();
    fixture.failLifecycleRead();
    (await expectRejection(box.suspend())).toMatchObject({
      outcome: { kind: "sandbox_suspend", status: "partial", acknowledged: true },
    });
    expect((await box.inspect()).state).toBe("suspended");
    (await expectRejection(box.resume())).toMatchObject({
      outcome: { kind: "sandbox_resume", status: "partial", acknowledged: true },
    });
    expect((await box.inspect()).state).toBe("running");
    expect(fixture.calls.filter((call) => call.method === "SuspendVm")).toHaveLength(1);
    expect(fixture.calls.filter((call) => call.method === "WakeVm")).toHaveLength(1);
    await box.destroy();
  } finally {
    await client.close();
  }
});

test("native terminal readiness failure retains expiry acknowledgement and normal cleanup identity", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    fixture.machineStates(["pending", "pending", "failed"]);
    const operation = await client.sandboxes.submitCreate();
    let saved: import("@beachside/adapter").ResourceReference<"sandbox"> | undefined;

    try {
      await operation.observe();
      throw Error("Expected readiness failure");
    } catch (error) {
      expect(error).toMatchObject({
        code: "OUTCOME_UNKNOWN",
        outcome: {
          kind: "create",
          status: "partial",
          setup: { expiry: "acknowledged", readiness: "unconfirmed" },
        },
      });

      if (error instanceof OutcomeUnknownError) {
        const outcome = (await import("@beachside/adapter")).OperationOutcome.parse(error.outcome);

        if (outcome.kind === "create") saved = outcome.sandbox;
      }
    }

    expect(fixture.observedStates).toEqual(["pending", "pending", "failed"]);
    (await expectRejection((await client.recover(operation.reference)).observe())).toMatchObject({
      outcome: { kind: "create", status: "partial", sandbox: saved },
    });
    expect(fixture.effects.create).toBe(1);
    // The timer was written with the machine, so no separate expiry call was needed.
    expect(fixture.calls.filter((call) => call.method === "SetDeleteAfter")).toHaveLength(0);
    expect(fixture.calls.filter((call) => call.method === "Exec")).toHaveLength(0);

    if (!saved) throw Error("Known sandbox reference missing");
    await (await client.sandboxes.get(saved)).destroy();
  } finally {
    await client.close();
  }
});

test("native readiness polls pending and starting before probing a running guest", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    fixture.machineStates(["pending", "pending", "pending", "starting", "running"]);
    const box = await client.sandboxes.create();
    expect(fixture.observedStates).toEqual([
      "pending",
      "pending",
      "pending",
      "starting",
      "running",
      "running",
    ]);
    expect(fixture.calls.filter((call) => call.method === "Exec")).toHaveLength(1);
    expect(fixture.calls.find((call) => call.method === "Exec")?.request).toMatchObject({
      command: "true",
    });
    expect(fixture.effects.create).toBe(1);
    // The timer was written with the machine, so no separate expiry call was needed.
    expect(fixture.calls.filter((call) => call.method === "SetDeleteAfter")).toHaveLength(0);
    await box.destroy();
  } finally {
    await client.close();
  }
});

test("native readiness retries a failed true probe while preserving the created machine", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    fixture.execFailures(1);
    const box = await client.sandboxes.create();
    expect(fixture.calls.filter((call) => call.method === "Exec")).toHaveLength(2);
    expect(
      fixture.calls.filter((call) => call.method === "Exec").map((call) => call.request),
    ).toMatchObject([
      { command: "true", vmId: box.id },
      { command: "true", vmId: box.id },
    ]);
    expect(fixture.effects.create).toBe(1);
    // The timer was written with the machine, so no separate expiry call was needed.
    expect(fixture.calls.filter((call) => call.method === "SetDeleteAfter")).toHaveLength(0);
    await box.destroy();
  } finally {
    await client.close();
  }
});

test("public and protected previews pin configured routes with explicit auth and verify identity", async () => {
  const { fixture, adapter, connect } = await setup();
  const defaults = await connect();

  try {
    const box = await defaults.sandboxes.create();
    expect(
      fixture.calls.filter((call) => call.method === "CreateVm").at(-1)?.request,
    ).toMatchObject({
      config: { network: { proxies: [{ name: "beachside-3000", port: 3000, auth: "off" }] } },
    });
    expect(fixture.machines.get(box.id)?.botProtectionMode).toBe("on");
    expect(await box.preview(3000)).toMatchObject({
      access: "public",
      url: expect.stringContaining("https://beachside-3000."),
    });
    // A public preview rejects if the route's auth was turned on outside Beachside.
    const route = fixture.machines.get(box.id)?.proxies[0];

    if (route) route.auth = "on";
    (await expectRejection(box.preview(3000))).toMatchObject({ code: "CONFLICT" });
    await box.destroy();
  } finally {
    await defaults.close();
  }

  const protectedClient = await Beachside.connect({
    adapter,
    config: { org: "main", network: "internet", preview: { access: "protected" } },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    const box = await protectedClient.sandboxes.create();
    expect(
      fixture.calls.filter((call) => call.method === "CreateVm").at(-1)?.request,
    ).toMatchObject({
      config: { network: { proxies: [{ name: "beachside-3000", port: 3000, auth: "on" }] } },
    });
    expect(fixture.machines.get(box.id)?.botProtectionMode).toBe("on");
    const before = fixture.calls.length;
    const access = await box.preview(3000);
    expect(Date.parse(access.expiresAt ?? "")).toBeGreaterThan(Date.now());
    expect(access).toMatchObject({
      access: "protected",
      url: expect.stringContaining("https://beachside-3000."),
      headers: { Authorization: expect.stringMatching(/^Bearer bxdm_/) },
      expiresAt: expect.any(String),
    });
    expect(fixture.calls.slice(before).map((call) => call.method)).toEqual([
      "GetVm",
      "ListProxies",
      "CreateMachineToken",
    ]);
    // A protected preview rejects if the route's auth was turned off outside Beachside.
    const route = fixture.machines.get(box.id)?.proxies[0];

    if (route) route.auth = "off";
    (await expectRejection(box.preview(3000))).toMatchObject({ code: "CONFLICT" });
    await box.destroy();
  } finally {
    await protectedClient.close();
  }

  const client = await Beachside.connect({
    adapter,
    config: {
      org: "main",
      networkPolicy: "internet",
      size: 1,
      preview: { access: "public", ports: [3000, 8080] },
    },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    const box = await client.sandboxes.create();
    expect(
      fixture.calls.filter((call) => call.method === "CreateVm").at(-1)?.request,
    ).toMatchObject({
      config: {
        vcpu: 1,
        network: {
          proxies: [
            { name: "beachside-3000", port: 3000, auth: "off" },
            { name: "beachside-8080", port: 8080, auth: "off" },
          ],
        },
      },
    });
    const before = fixture.calls.length;
    expect(await box.preview(3000)).toMatchObject({
      access: "public",
      url: expect.stringContaining("https://beachside-3000."),
    });
    expect(fixture.calls.slice(before).map((call) => call.method)).toEqual([
      "GetVm",
      "ListProxies",
    ]);
    fixture.machines.get(box.id)?.proxies.push({ name: "beachside-9000", port: 9000 });
    const unconfigured = fixture.calls.length;
    (await expectRejection(box.preview(9000))).toMatchObject({ code: "UNSUPPORTED" });
    expect(fixture.calls).toHaveLength(unconfigured);
    await box.suspend();
    const sleeping = fixture.calls.length;
    (await expectRejection(box.preview(3000))).toMatchObject({ code: "CONFLICT" });
    expect(fixture.calls.slice(sleeping).map((call) => call.method)).toEqual(["GetVm"]);
    await box.destroy();
  } finally {
    await client.close();
  }
});

test("read-only disk mounts are exact and reusable after fresh-client cleanup; hibernation wakes once", async () => {
  const { fixture, connect } = await setup();
  let client = await connect();

  try {
    const disk = await client.volumes.create({ name: "readonly" });
    const diskRef = JSON.parse(JSON.stringify(disk.reference));

    const box = await client.sandboxes.create({
      mounts: [disk.at("/data", { access: "read-only" })],
    });

    expect(
      fixture.calls.filter((call) => call.method === "CreateVm").at(-1)?.request,
    ).toMatchObject({
      config: {
        volumes: [{ diskId: disk.reference.nativeId, mountPath: "/data", readOnly: true }],
      },
    });
    const machine = fixture.machines.get(box.id)!;
    machine.status = "hibernated";
    expect((await box.resume()).execution).toBe("resumed");
    expect(fixture.calls.filter((call) => call.method === "WakeVm")).toHaveLength(1);
    const reference = box.reference;

    if (!reference) throw Error("Missing sandbox reference");
    await client.close();
    client = await connect();
    const reopened = await client.sandboxes.get(reference);
    const cleanup = await reopened.destroy({ storage: "allow-unconfirmed" });
    expect(cleanup.mountDurability).toMatchObject([{ path: "/data", status: "unconfirmed" }]);
    const borrowed = await client.volumes.get(diskRef);
    await borrowed.delete();
    expect(fixture.disks.size).toBe(0);
  } finally {
    await client.close();
  }
});

test("public preview rejects empty/duplicate ports before connecting", async () => {
  const { adapter, fixture } = await setup();

  for (const ports of [[], [3000, 3000]])
    (
      await expectRejection(
        Beachside.connect({
          adapter,
          config: { org: "main", networkPolicy: "internet", preview: { access: "public", ports } },
          credentials: { apiKey: "fixture-main" },
        }),
      )
    ).toBeDefined();
  expect(fixture.calls).toHaveLength(0);
});

test("exec retains confirmed exit and captured bytes after a transport failure", async () => {
  const { fixture } = await setup();

  const adapter = createBoxdAdapter((key) => {
    const native = fixture.factory(key);

    return {
      ...native,
      run(ctx, action) {
        if (ctx.output) {
          ctx.output.stdout.push(Uint8Array.of(0, 255));
          ctx.output.stderr.push(Uint8Array.of(128));
          ctx.confirmedExit = 7;

          return Promise.reject(Error("transport failed after terminal receipt"));
        }

        return native.run(ctx, action);
      },
    };
  });

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", networkPolicy: "internet" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    const box = await client.sandboxes.create();

    (await expectRejection(box.exec({ command: { kind: "argv", argv: ["false"] } }))).toMatchObject(
      {
        code: "NONZERO_EXIT",
        result: {
          exitCode: 7,
          truncated: true,
          stdout: Uint8Array.of(0, 255),
          stderr: Uint8Array.of(128),
        },
      },
    );
  } finally {
    await client.close();
  }
});

test("boxd lists org machines with unknown-ownership references that reopen", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const created = [await client.sandboxes.create(), await client.sandboxes.create()];
    const external = crypto.randomUUID();
    const template = fixture.machines.get(created[0]!.id)!;
    fixture.machines.set(external, { ...template, vmId: external, name: "external" });
    fixture.machines.set("not-a-uuid", { ...template, vmId: "not-a-uuid", status: "stopped" });
    const foreign = crypto.randomUUID();
    fixture.machines.set(foreign, { ...template, vmId: foreign, billingOrgId: "org-other" });
    const before = fixture.calls.length;

    const first = await client.sandboxes.list({ limit: 2 });
    const second = await client.sandboxes.list({ cursor: first.nextCursor, limit: 2 });
    expect(fixture.calls.slice(before).map((call) => call.method)).toEqual(["ListVms", "ListVms"]);
    expect(first.coverage).toBe("provider-scope");
    expect(first.nextCursor).toBe("2");
    expect(second.nextCursor).toBeUndefined();

    const items = [...first.items, ...second.items];

    const expected = [...created.map((box) => box.id), external, "not-a-uuid"].sort((a, b) =>
      a.localeCompare(b),
    );

    expect(items.map((item) => item.id)).toEqual(expected);
    expect(items.find((item) => item.id === "not-a-uuid")).toEqual({
      id: "not-a-uuid",
      state: "stopped",
      reference: null,
      // The machine has no labels; the creation time is native.
      labels: {},
      createdAt: new Date(1_800_000_000_000).toISOString(),
    });

    const listed = items.find((item) => item.id === external)!;
    expect(listed.state).toBe("running");
    expect(listed.reference).toMatchObject({ nativeId: external, ownership: "unknown" });
    expect(listed.reference?.receipt).toBeUndefined();
    expect((await client.sandboxes.get(listed.reference!)).id).toBe(external);

    (await expectRejection(client.sandboxes.list({ cursor: "-1" }))).toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  } finally {
    await client.close();
  }
});

test("boxd writes create env to a private file before hand-out and never saves the values", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    expect((await client.capabilities()).createEnv).toBe(true);
    const before = fixture.calls.length;
    const box = await client.sandboxes.create({ env: { API_TOKEN: "fixture-env-'value'" } });
    const calls = fixture.calls.slice(before);
    const create = calls.find((call) => call.method === "CreateVm");
    const execs = calls.filter((call) => call.method === "Exec");

    const writes = execs.slice(
      execs.findIndex((call) => JSON.stringify(call.request).includes("umask")),
    );

    // Not sent as native create env, which exec sessions on an image machine never see.
    expect(JSON.stringify(create?.request)).not.toContain("fixture-env");
    expect(writes[0]?.request).toMatchObject({
      command: `/bin/sh -c 'umask 077 && cat >"$HOME/.beachside.env.tmp" && mv -f "$HOME/.beachside.env.tmp" "$HOME/.beachside.env"'`,
    });

    const written = writes
      .slice(1)
      .map((call) => z.object({ data: z.instanceof(Uint8Array) }).parse(call.request).data);

    expect(new TextDecoder().decode(Buffer.concat(written))).toBe(
      `export API_TOKEN='fixture-env-'\\''value'\\'''\n`,
    );
    expect(JSON.stringify(box.reference)).not.toContain("fixture-env");
    await box.destroy();
  } finally {
    await client.close();
  }
});

test("boxd reports a machine whose env file was not written instead of handing it out", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    fixture.execFrames([{ data: new Uint8Array(), exitCode: 1 }]);

    (await expectRejection(client.sandboxes.create({ env: { API_TOKEN: "x" } }))).toMatchObject({
      message: expect.stringContaining("sandbox env was not written"),
    });
  } finally {
    await client.close();
  }
});

test("boxd refuses create env it cannot hold before any native call", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const many = Object.fromEntries(Array.from({ length: 129 }, (_, index) => [`V${index}`, "x"]));

    for (const env of [many, { BIG: "x".repeat(32 * 1024 + 1) }, { "NOT-POSIX": "x" }])
      (await expectRejection(client.sandboxes.create({ env }))).toMatchObject({
        code: "INVALID_ARGUMENT",
        effect: "none",
      });
    expect(fixture.effects.create).toBe(0);
  } finally {
    await client.close();
  }
});

test("boxd leaves a machine's egress unrestricted by default, without an allowlist call", async () => {
  const { fixture, adapter } = await setup();

  const client = await Beachside.connect({
    adapter,
    config: { org: "main" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    expect((await client.capabilities()).network).toEqual(["blocked", "internet"]);
    const box = await client.sandboxes.create();

    expect(fixture.machines.get(box.id)!.egressAllow).toEqual([]);
    expect(fixture.calls.some((call) => call.method === "SetVmEgressAllow")).toBe(false);
  } finally {
    await client.close();
  }
});

test("bot protection can be turned off, and previews work in every mode", async () => {
  const { fixture, adapter } = await setup();

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", network: "internet", botProtection: "off" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    const box = await client.sandboxes.create();
    const machine = fixture.machines.get(box.id)!;
    expect(machine.botProtectionMode).toBe("off");

    for (const mode of ["off", "sleep_only", "on"]) {
      machine.botProtectionMode = mode;
      machine.botProtection = mode !== "off";
      expect(await box.preview(3000)).toMatchObject({ access: "public" });
    }
  } finally {
    await client.close();
  }
});

test("boxd labels and blocked egress reach the machine before it is handed out", async () => {
  const { fixture, adapter } = await setup();

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", network: "blocked" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    const box = await client.sandboxes.create({
      labels: { team: "infra", "app.kubernetes.io/name": "web" },
    });

    const machine = fixture.machines.get(box.id)!;
    expect(machine.labels).toEqual({ team: "infra", "app.kubernetes.io/name": "web" });
    expect(machine.egressAllow).toEqual(["none"]);

    const order = fixture.calls.map((call) => call.method);
    expect(order.indexOf("SetVmEgressAllow")).toBeLessThan(order.lastIndexOf("SetBotProtection"));

    const { items } = await client.sandboxes.list();
    expect(items.find((item) => item.id === box.id)?.labels).toEqual(machine.labels);

    // Opting into internet on one create clears an allowlist boxd gave the machine.
    fixture.defaultEgress(["api.example.com"]);
    const open = await client.sandboxes.create({ networkPolicy: "internet" });
    expect(fixture.machines.get(open.id)!.egressAllow).toEqual([]);

    const before = fixture.effects.create;

    for (const [key, value] of [
      ["boxd/owner", "me"],
      ["Upper", "x"],
      ["-edge", "x"],
      ["ok", "bad\u0001value"],
    ])
      (
        await expectRejection(client.sandboxes.create({ labels: { [key!]: value! } }))
      ).toMatchObject({
        code: "INVALID_ARGUMENT",
      });
    expect(fixture.effects.create).toBe(before);
  } finally {
    await client.close();
  }
});

test("a lost or refused egress response leaves the created machine unknown, never replayed", async () => {
  const { fixture, adapter } = await setup();

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", network: "blocked" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    for (const fail of [fixture.loseNextEgressResponse, fixture.rejectNextEgress]) {
      fail();
      const lost = await client.sandboxes.create().catch((error: Error) => error);
      expect(lost).toBeInstanceOf(OutcomeUnknownError);
    }

    expect(fixture.effects.create).toBe(2);
    expect(fixture.calls.filter((call) => call.method === "SetBotProtection")).toHaveLength(0);

    // Expiry is still installed, so a machine whose egress failed does not outlive its lifetime.
    for (const machine of fixture.machines.values())
      expect(machine.deleteAtMs).toBeGreaterThan(Date.now());
  } finally {
    await client.close();
  }
});

test("blocked egress is still installed when an older boxd's expiry fallback fails", async () => {
  const { fixture, adapter } = await setup();

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", network: "blocked" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    // An older boxd that ignores create-time timers gets a separate expiry call, after egress.
    fixture.ignoreCreateTimers();
    fixture.failExpiry();
    const lost = await client.sandboxes.create().catch((error: Error) => error);
    fixture.failExpiry(false);
    expect(lost).toBeInstanceOf(OutcomeUnknownError);

    const machine = [...fixture.machines.values()].at(-1)!;
    expect(machine.egressAllow).toEqual(["none"]);
  } finally {
    await client.close();
  }
});

test("restore applies blocked egress and merges labels over the captured ones", async () => {
  const { fixture, adapter } = await setup();

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", network: "blocked" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    const source = await client.sandboxes.create({ labels: { team: "infra", env: "dev" } });
    const { snapshot } = await source.snapshot();
    const egressCalls = () => fixture.calls.filter((call) => call.method === "SetVmEgressAllow");
    const before = egressCalls().length;
    const restored = await snapshot.restore({ labels: { env: "ci" } });

    // The restore's spec carries isolation, labels and egress, so it is blocked from first boot.
    expect(fixture.restoreSpecs.at(-1)).toEqual({
      isolated: true,
      labels: { env: "ci" },
      egress: ["none"],
    });
    const machine = fixture.machines.get(restored.id)!;
    expect(machine.egressAllow).toEqual(["none"]);
    expect(machine.labels).toEqual({ team: "infra", env: "ci" });
    expect(machine.deleteAtMs).toBeGreaterThan(Date.now());
    expect(egressCalls()).toHaveLength(before);
  } finally {
    await client.close();
  }
});

test("regionTarget accepts only bare https endpoints", () => {
  expect(regionTarget("https://nyc.boxd.sh")).toBe("nyc.boxd.sh:443");
  expect(regionTarget("https://nyc.boxd.sh:8443/")).toBe("nyc.boxd.sh:8443");

  for (const bad of ["not a url", "http://nyc.boxd.sh", "https://nyc.boxd.sh/api", "https://x?y=1"])
    expect(() => regionTarget(bad)).toThrow(AdapterError);
});

test("a configured region sends machine calls to its endpoint and binds references to it", async () => {
  const { fixture, adapter } = await setup();

  const connect = (region?: string) =>
    Beachside.connect({
      adapter,
      config: region
        ? { org: "main", network: "internet", region }
        : { org: "main", network: "internet" },
      credentials: { apiKey: "fixture-main" },
    });

  const nyc = await connect("nyc");
  const home = await connect();

  try {
    expect(fixture.dialed).toEqual(["nyc.boxd.sh:9443"]);
    const box = await nyc.sandboxes.create({ region: "nyc" });
    const create = fixture.calls.find((call) => call.method === "CreateVm");
    expect(create?.regional).toBe(true);
    expect(fixture.calls.find((call) => call.method === "ListOrgs")?.regional).toBe(false);
    expect(box.reference?.scope.partition).toMatchObject({
      endpoint: "https://nyc.boxd.sh:9443",
      zone: "nyc.boxd.sh",
    });

    // A reference made in one region does not open from another.
    (await expectRejection(home.sandboxes.get(box.reference!))).toMatchObject({ code: "CONFLICT" });

    for (const region of ["fra", "sgp"] as const)
      (await expectRejection(nyc.sandboxes.create({ region }))).toMatchObject({
        code: "UNSUPPORTED",
      });
    (await expectRejection(home.sandboxes.create({ region: "nyc" }))).toMatchObject({
      code: "UNSUPPORTED",
    });
  } finally {
    await nyc.close();
    await home.close();
  }

  // The home region keeps the home endpoint; unknown and unenabled regions refuse at connect.
  const fra = await connect("fra");
  await fra.close();
  expect(fixture.dialed).toEqual(["nyc.boxd.sh:9443"]);

  (await expectRejection(connect("sgp"))).toMatchObject({ code: "FORBIDDEN" });
  (await expectRejection(connect("syd"))).toMatchObject({ code: "INVALID_ARGUMENT" });
});

const snapshotCalls = (fixture: Awaited<ReturnType<typeof boxdFixture>>, method: string) =>
  fixture.calls.filter((call) => call.method === method);

test("boxd passes the shared snapshot suite", async () => {
  const { adapter } = await setup();

  const client = await Beachside.connect({
    adapter,
    config: {
      org: "main",
      network: "internet",
      snapshots: { preserve: Preserve.FILESYSTEM_AND_MEMORY },
    },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    await snapshotSuite({
      client,
      path: "/root/beachside-suite.bin",
      preserve: Preserve.FILESYSTEM_AND_MEMORY,
    });
  } finally {
    await client.close();
  }
});

test("snapshots capture memory under a unique name and restore that exact version", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const source = await client.sandboxes.create();
    fixture.snapshotPendingReads(2);
    const captured = await source.snapshot();
    const { snapshot } = captured;

    expect(snapshotCalls(fixture, "CreateSnapshot")).toHaveLength(1);
    expect(snapshotCalls(fixture, "CreateSnapshot")[0]?.request).toMatchObject({
      vm: source.id,
      name: expect.stringMatching(/^beachside-snapshot-[0-9a-f]{24}$/),
    });
    expect(snapshot.reference).toMatchObject({
      kind: "snapshot",
      provider: "boxd",
      generation: "1",
      ownership: "verified-created",
    });
    expect(captured.capture).toEqual({
      preserve: "filesystem+memory",
      interruption: "pause",
      restoreExecution: "resume",
    });
    expect(captured.source.state).toBe("running");
    expect((await source.inspect()).state).toBe("running");

    expect(await snapshot.inspect()).toMatchObject({
      preserve: "filesystem+memory",
      restoreExecution: "resume",
      state: "ready",
      mountHandling: "none",
      restore: { networkPolicies: ["blocked", "internet"], resources: false, mounts: false },
    });

    const listed = await client.snapshots.list({ limit: 10 });
    expect(listed.coverage).toBe("provider-scope");
    expect(listed.items.map((item) => item.reference)).toEqual([
      { ...snapshot.reference, ownership: "unknown" },
    ]);

    const restored = await snapshot.restore();
    expect(restored.id).not.toBe(source.id);
    expect(snapshotCalls(fixture, "CreateVmFromSnapshot").at(-1)?.request).toMatchObject({
      snapshot: snapshot.reference.nativeId,
      version: 1,
      org: "main",
      isolated: true,
    });
    const machine = structuredClone(fixture.machines.get(restored.id));
    expect(machine).toMatchObject({
      botProtectionMode: "on",
      sourceInfo: { kind: "snapshot", version: 1, id: snapshot.reference.nativeId },
    });
    expect(machine?.deleteAtMs).toBeGreaterThan(Date.now());
    expect((await restored.inspect()).state).toBe("running");

    await snapshot.delete();
    expect(fixture.snapshots.size).toBe(0);
    (await expectRejection(snapshot.inspect())).toMatchObject({ code: "NOT_FOUND" });
  } finally {
    await client.close();
  }
});

test("a snapshot saved again outside Beachside no longer restores or deletes by its old reference", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const source = await client.sandboxes.create();
    const { snapshot } = await source.snapshot();
    fixture.resaveSnapshot(snapshot.reference.nativeId);

    (await expectRejection(snapshot.inspect())).toMatchObject({ code: "CONFLICT" });
    (await expectRejection(snapshot.restore())).toMatchObject({ code: "CONFLICT" });
    (await expectRejection(snapshot.delete())).toMatchObject({ code: "CONFLICT" });
    expect(snapshotCalls(fixture, "CreateVmFromSnapshot")).toHaveLength(0);
    expect(snapshotCalls(fixture, "DeleteSnapshot")).toHaveLength(0);
    expect(fixture.snapshots.size).toBe(1);
  } finally {
    await client.close();
  }
});

test("a restore that boots a newer snapshot version is unknown and keeps the machine identity", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const source = await client.sandboxes.create();
    const { snapshot } = await source.snapshot();
    fixture.restoreNextFromLaterVersion();

    const error = await snapshot.restore().then(
      () => undefined,
      (failure: Error) => failure,
    );

    expect(error).toBeInstanceOf(OutcomeUnknownError);
    const restored = [...fixture.machines.values()].find((machine) => machine.sourceInfo);
    expect(error).toMatchObject({
      outcome: { kind: "snapshot_restore", sandbox: { nativeId: restored?.vmId } },
    });
    expect(snapshotCalls(fixture, "CreateVmFromSnapshot")).toHaveLength(1);
  } finally {
    await client.close();
  }
});

test("a lost capture response recovers by the checkpointed name without capturing again", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const source = await client.sandboxes.create();
    fixture.loseNextSnapshotResponse();
    const { snapshot } = await source.snapshot();

    expect(snapshotCalls(fixture, "CreateSnapshot")).toHaveLength(1);
    expect(snapshot.reference).toMatchObject({ generation: "1", ownership: "verified-created" });
    expect(fixture.snapshots.get(snapshot.reference.nativeId)?.status).toBe("ready");
  } finally {
    await client.close();
  }
});

test("a failed capture is unknown and names the snapshot to clean up", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const source = await client.sandboxes.create();
    fixture.failNextSnapshot();

    const error = await source.snapshot().then(
      () => undefined,
      (failure: Error) => failure,
    );

    const [id] = fixture.snapshots.keys();

    expect(error).toBeInstanceOf(OutcomeUnknownError);
    expect(error).toMatchObject({
      outcome: { kind: "snapshot_capture", status: "unknown", snapshot: { nativeId: id } },
    });
    expect(snapshotCalls(fixture, "CreateSnapshot")).toHaveLength(1);
  } finally {
    await client.close();
  }
});

test("capture and restore reject what boxd cannot do before any native mutation", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const source = await client.sandboxes.create();

    for (const request of [
      { requirements: { preserve: "filesystem" as const } },
      { requirements: { maxInterruption: "none" as const } },
      { retention: { cleanupAfterSeconds: 3600 } },
    ])
      (await expectRejection(source.snapshot(request))).toMatchObject({ code: "UNSUPPORTED" });

    const volume = await client.volumes.create({ name: "workspace" });
    const mounted = await client.sandboxes.create({ mounts: [volume.at("/workspace")] });
    (await expectRejection(mounted.snapshot())).toMatchObject({ code: "UNSUPPORTED" });
    expect(snapshotCalls(fixture, "CreateSnapshot")).toHaveLength(0);

    const { snapshot } = await source.snapshot();
    (await expectRejection(snapshot.restore({ env: { A: "b" } }))).toMatchObject({
      code: "UNSUPPORTED",
    });
    (await expectRejection(snapshot.restore({ labels: { "boxd/owner": "x" } }))).toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    (await expectRejection(snapshot.restore({ resources: { vcpu: 4 } }))).toMatchObject({
      code: "UNSUPPORTED",
    });
    expect(snapshotCalls(fixture, "CreateVmFromSnapshot")).toHaveLength(0);
    await mounted.destroy({ storage: "allow-unconfirmed" });
  } finally {
    await client.close();
  }
});

test("boxd setup accepts memory-keeping depth and rejects filesystem-only before any provider call", async () => {
  const { fixture, adapter } = await setup();
  const base = { org: "main", network: "internet" } as const;

  const client = await Beachside.connect({
    adapter,
    config: {
      ...base,
      snapshots: { preserve: Preserve.FILESYSTEM_AND_MEMORY },
      lifecycle: { suspension: { preserve: Preserve.FILESYSTEM_AND_MEMORY } },
    },
    credentials: { apiKey: "fixture-main" },
  });

  await client.close();
  const before = fixture.calls.length;

  for (const config of [
    { ...base, snapshots: { preserve: Preserve.FILESYSTEM } },
    { ...base, lifecycle: { suspension: { preserve: Preserve.FILESYSTEM } } },
  ])
    (
      await expectRejection(
        Beachside.connect({ adapter, config, credentials: { apiKey: "fixture-main" } }),
      )
    ).toMatchObject({ code: "UNSUPPORTED" });
  expect(fixture.calls).toHaveLength(before);
});

test("boxd forks a running machine natively, keeping its egress and merging labels", async () => {
  const { fixture, adapter } = await setup();
  const forks = () => fixture.calls.filter((call) => call.method === "ForkVm").length;

  const client = await Beachside.connect({
    adapter,
    config: { org: "main" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    const box = await client.sandboxes.create({
      networkPolicy: "internet",
      labels: { team: "infra" },
    });

    expect((await box.capabilities()).fork).toMatchObject({
      status: "supported",
      value: { preserve: "filesystem+memory", interruption: "pause", execution: "resume" },
    });

    const forked = await box.fork({ labels: { branch: "a" }, lifetimeSeconds: 600 });
    const machine = fixture.machines.get(forked.id)!;
    expect(forked.id).not.toBe(box.id);
    expect(forks()).toBe(1);
    expect(machine.sourceInfo).toMatchObject({ kind: "fork", id: box.id });
    expect(machine.egressAllow).toEqual([]);
    expect(machine.labels).toEqual({ team: "infra", branch: "a" });
    expect(machine.deleteAtMs).toBeGreaterThan(0);
    expect((await box.inspect()).state).toBe("running");

    (await expectRejection(box.fork({ labels: { "boxd/owner": "me" } }))).toMatchObject({
      code: "INVALID_ARGUMENT",
    });

    // The merged labels have the 64-label limit: checkFork() and fork() both refuse before any fork.
    const many = Object.fromEntries(Array.from({ length: 63 }, (_, i) => [`k${i}`, "v"]));
    fixture.machines.get(box.id)!.labels = { team: "infra", ...many };
    expect(await box.checkFork({ labels: { branch: "b" } })).toMatchObject({
      status: "unsupported",
    });
    (await expectRejection(box.fork({ labels: { branch: "b" } }))).toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    expect((await box.checkFork({ labels: { team: "ops" } })).status).toBe("supported");
    fixture.machines.get(box.id)!.labels = { team: "infra" };

    // A custom allowlist set outside Beachside would carry into the fork, so it is refused,
    // and checkFork() reports that from the source before anything is sent.
    fixture.machines.get(box.id)!.egressAllow = ["api.example.com"];
    expect(await box.checkFork()).toMatchObject({ status: "unsupported" });
    (await expectRejection(box.fork())).toMatchObject({ code: "UNSUPPORTED" });
    expect(forks()).toBe(1);
  } finally {
    await client.close();
  }
});

test("a lost boxd fork response is unknown and never forks again", async () => {
  const { fixture, adapter } = await setup();
  const forks = () => fixture.calls.filter((call) => call.method === "ForkVm").length;

  const client = await Beachside.connect({
    adapter,
    config: { org: "main" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    const box = await client.sandboxes.create();
    fixture.loseNextCreateResponse();

    const lost = await box.fork().catch((error: Error) => error);
    expect(lost).toBeInstanceOf(OutcomeUnknownError);

    if (!(lost instanceof OutcomeUnknownError)) throw lost;
    expect(lost.reference.kind).toBe("sandbox_fork");

    // The fork UUID never reached the adapter, so recovery reports it unknown and never forks again.
    (await expectRejection((await client.recover(lost.reference)).observe())).toBeInstanceOf(
      OutcomeUnknownError,
    );
    expect(forks()).toBe(1);
  } finally {
    await client.close();
  }
});

test("a boxd allowlist connection creates, restores and forks with its list and refuses other networks", async () => {
  const { fixture, adapter } = await setup();
  const allow = ["GitHub.com", "*.npmjs.org", "203.0.113.0/24", "198.51.100.7"];
  const sent = ["*.npmjs.org", "github.com", "198.51.100.7/32", "203.0.113.0/24"];

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", network: { allow } },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    expect((await client.capabilities()).network).toEqual(["allow"]);
    const creates = fixture.effects.create;
    (await expectRejection(client.sandboxes.create({ network: "internet" }))).toMatchObject({
      code: "UNSUPPORTED",
    });
    expect(fixture.effects.create).toBe(creates);

    const box = await client.sandboxes.create();
    expect(fixture.machines.get(box.id)!.egressAllow).toEqual(sent);

    // boxd may report an address without its /32; that is still this connection's list.
    fixture.machines.get(box.id)!.egressAllow = [...sent.slice(0, 2), "198.51.100.7", sent[3]!];
    const forked = await box.fork();
    expect(fixture.machines.get(forked.id)!.egressAllow).toContain("198.51.100.7");

    // A source whose list changed outside Beachside would hand its list to the fork.
    fixture.machines.get(box.id)!.egressAllow = ["example.com"];
    (await expectRejection(box.fork())).toMatchObject({ code: "UNSUPPORTED" });
    fixture.machines.get(box.id)!.egressAllow = [...sent];

    const { snapshot } = await box.snapshot();
    (await expectRejection(snapshot.restore({ network: "blocked" }))).toMatchObject({
      code: "UNSUPPORTED",
    });
    const restored = await snapshot.restore();
    expect(fixture.restoreSpecs.at(-1)).toMatchObject({ egress: sent });
    expect(fixture.machines.get(restored.id)!.egressAllow).toEqual(sent);
  } finally {
    await client.close();
  }
});

test("boxd allowlists take public IPv4 ranges only and refuse at connect", async () => {
  const { fixture, adapter } = await setup();

  for (const entry of ["10.1.0.0/16", "192.168.1.1", "100.64.0.0/10", "8.0.0.0/4"]) {
    const calls = fixture.calls.length;
    (
      await expectRejection(
        Beachside.connect({
          adapter,
          config: { org: "main", network: { allow: ["github.com", entry] } },
          credentials: { apiKey: "fixture-main" },
        }),
      )
    ).toMatchObject({ code: "UNSUPPORTED" });
    expect(fixture.calls.length).toBe(calls);
  }
});

test("a boxd allowlist the provider refuses leaves the machine reaching nothing", async () => {
  const { fixture, adapter } = await setup();

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", network: { allow: ["*.amazonaws.com"] } },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    fixture.rejectNextEgress();
    const lost = await client.sandboxes.create().catch((error: Error) => error);
    expect(lost).toBeInstanceOf(OutcomeUnknownError);
    expect([...fixture.machines.values()].at(-1)!.egressAllow).toEqual(["none"]);
  } finally {
    await client.close();
  }
});

test("file operations without python3 fail cleanly instead of reporting an unknown outcome", async () => {
  const { fixture } = await setup();

  const adapter = createBoxdAdapter((key) => {
    const native = fixture.factory(key);

    return {
      ...native,
      run: (ctx, action) => native.run(ctx, helperMissing(ctx, action)),
    };
  });

  const client = await Beachside.connect({
    adapter,
    config: { org: "main", networkPolicy: "internet" },
    credentials: { apiKey: "fixture-main" },
  });

  try {
    const box = await client.sandboxes.create();

    (await expectRejection(box.makeDirectory("/work/a"))).toMatchObject({
      code: "UNSUPPORTED",
      effect: "none",
    });
  } finally {
    await client.close();
  }
});

test("guest access on a suspended machine is refused instead of waking it", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const box = await client.sandboxes.create();
    await box.suspend();
    const before = fixture.calls.filter((call) => call.method === "Exec").length;

    (await expectRejection(box.exec({ command: { kind: "argv", argv: ["true"] } }))).toMatchObject({
      code: "UNAVAILABLE",
    });
    (await expectRejection(box.readFile("/etc/hostname"))).toMatchObject({ code: "UNAVAILABLE" });
    expect(fixture.calls.filter((call) => call.method === "Exec")).toHaveLength(before);
    expect((await box.inspect()).state).toBe("suspended");
  } finally {
    await client.close();
  }
});

test("SSH targets point at the machine's proxy port with the proxy host key and link keys on request", async () => {
  const { fixture, connect } = await setup();
  const client = await connect();

  try {
    const before = fixture.calls.length;
    expect((await client.capabilities()).ssh).toEqual({
      status: "supported",
      value: {
        auth: "publicKey",
        publicKey: "optional",
        scope: "account",
        hostKeys: true,
        expires: false,
        proxy: "none",
      },
    });
    // Discovery reads the adapter's declaration only.
    expect(fixture.calls.slice(before).map((call) => call.method)).not.toContain("ListVms");

    const box = await client.sandboxes.create();
    const machine = fixture.machines.get(box.id)!;

    expect(await box.sshTarget()).toEqual({
      host: `${machine.name}.boxd.sh`,
      port: machine.sshPort!,
      username: "boxd",
      auth: { method: "publicKey" },
      hostKeys: [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
      ],
    });
    expect(fixture.linkedKeys).toEqual([]);

    const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ6NmfFmPe5F6JfhlRYTwIlb4p6jMlX0E2wl0zyUjC2K";
    await box.sshTarget({ publicKey: `${key} laptop` });
    expect(fixture.linkedKeys).toEqual([key]);

    machine.sshDisabled = true;
    (await expectRejection(box.sshTarget())).toMatchObject({ code: "CONFLICT" });
    machine.sshDisabled = false;

    // A refused target never links the key.
    fixture.sshHostKey("");
    (await expectRejection(box.sshTarget({ publicKey: key }))).toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(fixture.linkedKeys).toEqual([key]);

    machine.status = "suspended";
    (await expectRejection(box.sshTarget())).toMatchObject({ code: "UNAVAILABLE" });
    expect(fixture.linkedKeys).toHaveLength(1);
  } finally {
    await client.close();
  }
});
