import { expect, test } from "bun:test";
import { adapterSuite } from "@beachside/adapter/testing";
import { Image, NonzeroExitError, OutcomeUnknownError, secret } from "beachside";
import { z } from "zod";
import { setup, type ArchilFixture } from "./fixture.test-support";

const creates = (fixture: ArchilFixture) =>
  fixture.calls.filter((call) => call.method === "POST" && call.path === "/api/sandboxes");

test("Archil conformance: one native attempt, regions and rotated keys, lost and late responses", async () => {
  const { fixture, adapter } = setup();

  const report = await adapterSuite({
    adapter,
    fixture: {
      config: { region: "aws-us-east-1", baseUrl: fixture.baseUrl },
      credentials: { apiKey: "fixture-main" },
      alternate: {
        config: { region: "aws-eu-west-1", baseUrl: fixture.baseUrl },
        credentials: { apiKey: "fixture-alt" },
      },
      rotatedCredentials: { apiKey: "fixture-rotated" },
      createInput: { image: { kind: "oci", value: "node:24-bookworm" }, networkPolicy: "blocked" },
      counters: () => ({
        create: fixture.effects.create,
        destroy: fixture.effects.destroy,
        release: 0,
      }),
      expectedReleasesPerConnection: 0,
      loseNextCreateResponse: fixture.loseNextCreateResponse,
      holdNextCreateResponse: fixture.holdNextCreateResponse,
      releaseHeldCreateResponse: fixture.releaseHeldCreateResponse,
      assertNativeRetriesDisabled() {
        expect(creates(fixture)).toHaveLength(0);
      },
    },
  });

  expect(report.counters).toEqual({ create: 3, destroy: 1, release: 0 });
  // Each create effect came from exactly one outbound request.
  expect(creates(fixture)).toHaveLength(3);
});

test("create sends an explicit image, exact size, session budget, blocked egress and a name", async () => {
  const { fixture, connect } = setup();
  const client = await connect({ network: "blocked", resources: { vcpus: 1.5, memoryMiB: 3000 } });

  try {
    expect((await client.capabilities()).network).toEqual([
      "blocked",
      "internet",
      "archil-managed",
    ]);
    const box = await client.sandboxes.create({ env: { GREETING: "hi" } });

    expect(creates(fixture)[0]?.body).toMatchObject({
      base_image: "node:24-bookworm",
      vcpu_count: 2,
      mem_size_mib: 3000,
      max_ttl_seconds: 900,
      idle_ttl_seconds: 0,
      env: { GREETING: "hi" },
      network: { egress: { default: "deny" } },
    });
    expect(z.object({ name: z.string() }).parse(creates(fixture)[0]?.body).name).toMatch(
      /^bs-[0-9a-f]{24}$/,
    );

    const info = await box.inspect();
    expect(info).toMatchObject({
      state: "running",
      resources: { status: "known", value: { vcpus: 2, memoryMiB: 3000 } },
      idleStop: { status: "known", value: null },
    });

    await box.destroy();
    expect(fixture.sandboxes.size).toBe(0);
  } finally {
    await client.close();
  }
});

test("brokered secrets become header rules on open egress; the sandbox holds a placeholder", async () => {
  const { fixture, connect } = setup();
  const client = await connect({ network: "internet" });
  const KEY = "CANARY-archil-model-key";

  try {
    const box = await client.sandboxes.create({
      env: { MODE: "x", OPENAI_API_KEY: secret(KEY, { for: "openai" }) },
    });

    expect(creates(fixture)[0]?.body).toMatchObject({
      env: { MODE: "x", OPENAI_API_KEY: "beachside:OPENAI_API_KEY" },
      network: {
        egress: {
          default: "allow",
          allow: [
            {
              target: "api.openai.com",
              transform: { headers: { authorization: `Bearer ${KEY}` } },
            },
          ],
        },
      },
    });
    expect((await box.inspect()).state).toBe("running");
    await box.destroy();
  } finally {
    await client.close();
  }

  const blocked = await setup().connect({ network: "blocked" });

  try {
    await expect(
      blocked.sandboxes.create({ env: { OPENAI_API_KEY: secret(KEY, { for: "openai" }) } }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
  } finally {
    await blocked.close();
  }
});

test("a rotated key for the same account reopens a saved sandbox reference", async () => {
  const { connect } = setup();
  const main = await connect();
  const rotated = await connect({}, { apiKey: "fixture-rotated" });

  try {
    const box = await main.sandboxes.create();
    const saved = JSON.parse(JSON.stringify(box.reference));
    expect(JSON.stringify(saved)).not.toContain("fixture-main");
    expect((await rotated.sandboxes.get(saved)).id).toBe(box.id);
    await box.destroy();
  } finally {
    await main.close();
    await rotated.close();
  }
});

test("invalid labels, other regions and oversized resources are refused before any create", async () => {
  const { fixture, connect } = setup();
  const client = await connect();

  try {
    await expect(client.sandboxes.create({ labels: { "bad key": "x" } })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    expect(creates(fixture)).toHaveLength(0);
  } finally {
    await client.close();
  }

  await expect(connect({ resources: { vcpus: 64 } })).rejects.toMatchObject({
    code: "UNSUPPORTED",
  });
});

test("an idle sandbox pauses and wakes on request; a deleting one cannot promise to wake", async () => {
  const { fixture, connect } = setup();
  const client = await connect({ lifecycle: { idleSeconds: 300, wakeOnRequest: true } });

  try {
    expect((await client.capabilities()).idle).toMatchObject({
      wakeOnRequest: true,
      activity: ["calls"],
    });

    const box = await client.sandboxes.create({
      lifecycle: { idleSeconds: 120, wakeOnRequest: true },
    });

    expect(creates(fixture).at(-1)?.body).toMatchObject({ idle_ttl_seconds: 120 });
    expect((await box.inspect()).idleStop).toEqual({
      status: "known",
      value: { seconds: 120, action: "suspend", wakesOnRequest: true, activity: ["calls"] },
    });
  } finally {
    await client.close();
  }

  await expect(
    connect({ lifecycle: { idleSeconds: 300, onTimeout: "delete", wakeOnRequest: true } }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

  const deleting = await connect({ lifecycle: { idleSeconds: 300, onTimeout: "delete" } });

  try {
    await expect(
      deleting.sandboxes.create({ lifecycle: { wakeOnRequest: true } }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    // An idle timeout that deletes is not portable idle sleep.
    expect((await deleting.capabilities()).idle).toBeNull();
    await expect(
      deleting.sandboxes.create({ lifecycle: { idleSeconds: 120 } }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
  } finally {
    await deleting.close();
  }
});

test("labels round-trip on create and sandboxes.list, and onTimeout delete reports destroy action", async () => {
  const { fixture, connect } = setup();

  const client = await connect({
    lifecycle: { lifetimeSeconds: 900, idleSeconds: 120, onTimeout: "delete" },
  });

  try {
    const box = await client.sandboxes.create({
      labels: { env: "ci", "beachside.run/run": "abc-123" },
    });

    expect(creates(fixture).at(-1)?.body).toMatchObject({
      on_timeout: "delete",
      labels: { env: "ci", "beachside.run/run": "abc-123" },
    });
    const listed = await client.sandboxes.list();
    expect(listed.items.find((item) => item.id === box.id)?.labels).toEqual({
      env: "ci",
      "beachside.run/run": "abc-123",
    });
    const inspected = await box.inspect();
    expect(inspected.idleStop).toEqual({
      status: "unknown",
      reason: "Archil deletes the sandbox after 120s idle",
    });
    const renewed = await box.renew({ forSeconds: 600 });
    expect(renewed.observation?.expires).toMatchObject({
      status: "known",
      action: "destroy",
      scope: "running-session",
    });
    await box.suspend();
    const resumed = await box.resume();
    expect(resumed.observation?.expires).toMatchObject({
      status: "known",
      action: "destroy",
      scope: "running-session",
    });
    await box.destroy();
  } finally {
    await client.close();
  }
});

test("a Free-plan policy refusal is UNSUPPORTED, and a managed allowlist never passes as internet", async () => {
  const { fixture, connect } = setup({ plan: "free" });
  const client = await connect();

  try {
    await expect(client.sandboxes.create({ network: "blocked" })).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    await expect(client.sandboxes.create()).rejects.toBeInstanceOf(OutcomeUnknownError);
    expect(fixture.effects.create).toBe(1);
  } finally {
    await client.close();
  }
});

test("a Free-plan lifetime over the cap is a bad argument with the cap, not an unsupported sandbox", async () => {
  const { fixture, connect } = setup({ plan: "free" });
  const client = await connect({ network: "archil-managed" });

  try {
    const refused = client.sandboxes.create({ lifecycle: { lifetimeSeconds: 3600 } });
    await expect(refused).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(refused).rejects.toThrow(/Free plan at 30 minutes/);
    await expect(refused).rejects.not.toThrow(/unsupported/);
    expect(fixture.effects.create).toBe(0);
  } finally {
    await client.close();
  }
});

test("archil-managed takes the Free plan's managed allowlist and is refused as open egress", async () => {
  const free = setup({ plan: "free" });
  const freeClient = await free.connect({ network: "archil-managed" });

  try {
    await expect(freeClient.sandboxes.create({ network: "blocked" })).rejects.toThrow(
      /archil-managed/,
    );

    const box = await freeClient.sandboxes.create();
    expect(creates(free.fixture).at(-1)?.body).not.toHaveProperty("network");
    expect((await box.exec(["printf", "ok"])).stdoutText()).toBe("ok");

    const { snapshot } = await box.snapshot();
    const restored = await snapshot.restore({ requireIndependentLifecycle: false });
    expect(free.fixture.sandboxes.get(restored.id)?.managed).toBe(true);
  } finally {
    await freeClient.close();
  }

  const paid = setup();
  const paidClient = await paid.connect();

  try {
    expect((await paidClient.capabilities()).network).toContain("archil-managed");
    await expect(paidClient.sandboxes.create({ network: "archil-managed" })).rejects.toBeInstanceOf(
      OutcomeUnknownError,
    );
  } finally {
    await paidClient.close();
  }
});

test("an allowlist is a deny-by-default policy whose allow rules are checked after create", async () => {
  const { fixture, connect } = setup();
  const client = await connect({ network: { allow: ["*.GitHub.com", "192.168.14.9/24"] } });

  try {
    expect((await client.capabilities()).network).toEqual(["allow"]);
    const box = await client.sandboxes.create();
    expect(creates(fixture).at(-1)?.body).toMatchObject({
      network: { egress: { default: "deny", allow: ["*.github.com", "192.168.14.0/24"] } },
    });

    const { snapshot } = await box.snapshot();
    const restored = await snapshot.restore({ requireIndependentLifecycle: false });
    expect(restored.id).not.toBe(box.id);

    await expect(client.sandboxes.create({ network: "internet" })).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
  } finally {
    await client.close();
  }
});

test("a sandbox whose allowlist differs from the request is unknown, not ready", async () => {
  const { fixture, connect } = setup();
  const client = await connect({ network: { allow: ["github.com"] } });
  fixture.reportNextNetwork({ egress: { default: "deny", allow: ["github.com", "evil.example"] } });

  try {
    await expect(client.sandboxes.create()).rejects.toBeInstanceOf(OutcomeUnknownError);
  } finally {
    await client.close();
  }
});

test("a lost create response is found again by its name, never sent twice", async () => {
  const { fixture, connect } = setup();
  const client = await connect();

  try {
    fixture.loseNextCreateResponse();
    const lost = await client.sandboxes.submitCreate();
    await expect(lost.observe()).rejects.toBeInstanceOf(OutcomeUnknownError);

    const recovered = await (await client.recover(lost.reference)).wait();
    expect(recovered).toMatchObject({ reference: { nativeId: [...fixture.sandboxes.keys()][0] } });
    expect(creates(fixture)).toHaveLength(1);
  } finally {
    await client.close();
  }
});

test("exec keeps argv bytes, raw output, exit codes, stdin, env overrides and cwd", async () => {
  const { connect } = setup();
  const client = await connect();

  try {
    const box = await client.sandboxes.create({ env: { WHO: "sandbox" } });
    const tricky = 'it\'s "quoted"\n$HOME `x`';

    expect((await box.exec(["printf", "%s", tricky])).stdoutText()).toBe(tricky);

    const failed = await box
      .exec(["/bin/sh", "-c", "printf '\\377\\000A'; printf err >&2; exit 3"])
      .then(
        () => undefined,
        (error: Error) => error,
      );

    if (!(failed instanceof NonzeroExitError)) throw failed ?? Error("Expected exit 3");
    expect(failed.result.exitCode).toBe(3);
    expect([...failed.result.stdout]).toEqual([0xff, 0x00, 0x41]);

    expect(
      (
        await box.exec({
          command: { kind: "argv", argv: ["cat"] },
          stdin: new TextEncoder().encode("piped"),
        })
      ).stdoutText(),
    ).toBe("piped");
    expect((await box.exec(["/bin/sh", "-c", 'printf "%s" "$WHO"'])).stdoutText()).toBe("sandbox");
    expect(
      (
        await box.exec({
          command: { kind: "shell", script: 'printf "%s" "$WHO"' },
          env: { WHO: "call" },
        })
      ).stdoutText(),
    ).toBe("call");
    expect(
      (await box.exec({ command: { kind: "argv", argv: ["pwd"] }, cwd: "/tmp" }))
        .stdoutText()
        .trim(),
    ).toBe("/tmp");
  } finally {
    await client.close();
  }
});

test("exec output past the bound is drained, truncated, and the exit code still arrives", async () => {
  const { connect } = setup();
  const client = await connect();

  try {
    const box = await client.sandboxes.create();

    const result = await box.exec({
      command: { kind: "shell", script: "head -c 4096 /dev/zero; exit 0" },
      maxOutputBytes: 1000,
    });

    expect(result.exitCode).toBe(0);
    expect(result.truncated).toBe(true);
    expect(result.stdout).toHaveLength(1000);
  } finally {
    await client.close();
  }
});

test("previews expose a public hostname or mint a protected token header", async () => {
  const { connect } = setup();
  const protectedClient = await connect();
  const publicClient = await connect({ preview: { access: "public" } });

  try {
    const box = await protectedClient.sandboxes.create();
    const preview = await box.preview(3000);

    expect(preview).toMatchObject({ access: "protected" });
    expect(preview.url).toStartWith("https://3000-");
    expect("headers" in preview && preview.headers["X-Archil-Token"]).toStartWith("porttok-");

    const other = await publicClient.sandboxes.create();
    expect(await other.preview(8080)).toMatchObject({ access: "public" });
  } finally {
    await protectedClient.close();
    await publicClient.close();
  }
});

test("suspend pauses with memory, resume resumes it, and renew sends a session timeout", async () => {
  const { fixture, connect } = setup();
  const client = await connect();

  try {
    const box = await client.sandboxes.create();
    const suspended = await box.suspend();

    expect(suspended).toMatchObject({ preserve: "filesystem+memory", processes: "preserved" });
    expect(fixture.sandboxes.get(box.id)?.status).toBe("paused");

    const resuming = Date.now();
    const resumed = await box.resume();
    expect(resumed).toMatchObject({ execution: "resumed" });
    // The new session's budget counts from the resume.
    const budget = fixture.sandboxes.get(box.id)!.maxTtl * 1000;
    expect(resumed.observation.expires).toMatchObject({ status: "known", action: "suspend" });

    if (resumed.observation.expires.status !== "known") throw Error("Resume deadline unknown");
    expect(Date.parse(resumed.observation.expires.at)).toBeGreaterThanOrEqual(resuming + budget);
    expect(Date.parse(resumed.observation.expires.at)).toBeLessThanOrEqual(Date.now() + budget);
    expect(fixture.sandboxes.get(box.id)?.status).toBe("running");

    const before = Date.now();
    const renewed = await box.renew({ forSeconds: 600 });
    expect(renewed.observation?.expires).toMatchObject({
      status: "known",
      action: "suspend",
      scope: "running-session",
    });

    if (renewed.observation?.expires.status !== "known") throw Error("Renewal deadline unknown");
    const deadline = Date.parse(renewed.observation.expires.at);
    expect(deadline).toBeGreaterThanOrEqual(before + 600_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 600_000);
    // Inspect still cannot read the deadline back from Archil.
    expect((await box.inspect()).expires.status).toBe("unknown");
    expect(fixture.calls.find((call) => call.path.endsWith("/timeout"))?.body).toEqual({
      timeout: 600,
    });
  } finally {
    await client.close();
  }
});

test("filesystem suspension stops the sandbox and resume cold-starts it", async () => {
  const { fixture, connect } = setup();

  const client = await connect({
    lifecycle: { suspension: { preserve: "filesystem" } },
  });

  try {
    const box = await client.sandboxes.create();

    expect(await box.suspend()).toMatchObject({ preserve: "filesystem", processes: "terminated" });
    expect(fixture.sandboxes.get(box.id)?.status).toBe("stopped");
    expect(await box.resume()).toMatchObject({ execution: "fresh" });
  } finally {
    await client.close();
  }
});

test("image builds poll the native image until ready and boot by image id", async () => {
  const { fixture, connect } = setup();
  const client = await connect();

  try {
    const built = await client.images.build({ source: Image.oci("ghcr.io/acme/tool:1") });
    expect(built.prepared.value).toMatch(/^[0-9a-f]{64}$/);

    await client.sandboxes.create({ environment: Image.prepared(built.prepared.value) });
    expect(creates(fixture)[0]?.body).toMatchObject({ image_id: built.prepared.value });
  } finally {
    await client.close();
  }
});

test("errors never carry the API key", async () => {
  const { connect } = setup();

  await expect(connect({}, { apiKey: "key-supersecret" })).rejects.not.toThrow(/supersecret/);
});
