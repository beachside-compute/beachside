import { afterEach, describe, expect, test, setSystemTime } from "bun:test";
import { adapterSuite } from "@beachside/adapter/testing";
import { Beachside, Image, type BeachsideClient } from "beachside";
import { createRenderAdapter } from "./adapter";
import { startRenderFixture, type RenderFixture } from "./fixture.test-support";

const fixtures: RenderFixture[] = [];
const clients: BeachsideClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
});

async function setupFixture() {
  const fixture = await startRenderFixture();
  fixtures.push(fixture);

  return fixture;
}

function trackClient(client: BeachsideClient) {
  clients.push(client);

  return client;
}

describe("@beachside/render adapter", () => {
  test("passes @beachside/adapter conformance suite", async () => {
    const fixture = await setupFixture();

    const adapter = createRenderAdapter({
      baseUrl: fixture.baseUrl,
      pollIntervalMs: 5,
      settleTimeoutMs: 500,
    });

    const report = await adapterSuite({
      adapter,
      fixture: {
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
        },
        credentials: { apiKey: fixture.primary.apiKey },
        alternate: {
          config: {
            workspaceId: fixture.alternate.workspaceId,
            sandboxGroupId: fixture.alternate.groupId,
          },
          credentials: { apiKey: fixture.alternate.apiKey },
        },
        rotatedCredentials: { apiKey: fixture.primary.rotatedApiKey },
        createInput: {
          image: { kind: "prepared", value: "default" },
          networkPolicy: "internet",
        },
        counters: () => {
          const c = fixture.counters();

          return { create: c.create, destroy: c.destroy, release: c.release };
        },
        expectedReleasesPerConnection: 0,
        loseNextCreateResponse: () => fixture.loseNextCreateResponse(),
        holdNextCreateResponse: () => fixture.holdNextCreateResponse(),
        releaseHeldCreateResponse: () => fixture.releaseHeldCreateResponse(),
        assertNativeRetriesDisabled: async () => {
          const before = fixture.counters().httpCreates;
          fixture.failNextCreateWithServerError();

          const client = trackClient(
            await Beachside.connect({
              adapter,
              credentials: { apiKey: fixture.primary.apiKey },
              config: {
                workspaceId: fixture.primary.workspaceId,
                sandboxGroupId: fixture.primary.groupId,
              },
            }),
          );

          await expect(client.sandboxes.create()).rejects.toThrow();
          expect(fixture.counters().httpCreates - before).toBe(1);
        },
      },
    });

    expect(report.scenarios).toContain("native single-attempt evidence");
    expect(report.scenarios).toContain("independent verified scopes");
  });

  test("exec preserves argv, shell, binary bytes, and finite stdin", async () => {
    const fixture = await setupFixture();
    const adapter = createRenderAdapter({ baseUrl: fixture.baseUrl, pollIntervalMs: 5 });

    const client = trackClient(
      await Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
        },
      }),
    );

    const box = await client.sandboxes.create({ env: { GREETING: "hello-render" } });

    const argvRes = await box.exec([
      "python3",
      "-c",
      "import os,sys; sys.stdout.buffer.write(b'\\x00\\xff' + os.environ['GREETING'].encode()); sys.stderr.buffer.write(b'err\\x80')",
    ]);

    expect(argvRes.exitCode).toBe(0);
    expect(argvRes.stdout).toEqual(new Uint8Array([0x00, 0xff, ...Buffer.from("hello-render")]));
    expect(argvRes.stderr).toEqual(new Uint8Array([0x65, 0x72, 0x72, 0x80]));

    const stdinBytes = new Uint8Array([0x01, 0x00, 0xfe, 0x42]);

    const stdinRes = await box.exec({
      command: { kind: "argv", argv: ["cat"] },
      stdin: stdinBytes,
    });

    expect(stdinRes.stdout).toEqual(stdinBytes);

    const shellRes = await box.exec({
      command: { kind: "shell", script: "printf 'a b'; echo ' c' >&2" },
    });

    expect(shellRes.stdoutText()).toBe("a b");
    expect(shellRes.stderrText()).toBe(" c\n");

    await box.destroy();
  });

  test("files support binary read/write, no-clobber, overwrite, directories, and streams", async () => {
    const fixture = await setupFixture();
    const adapter = createRenderAdapter({ baseUrl: fixture.baseUrl, pollIntervalMs: 5 });

    const client = trackClient(
      await Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
        },
      }),
    );

    const box = await client.sandboxes.create();
    const dir = `/tmp/beachside-test-${crypto.randomUUID()}`;
    await box.makeDirectory(dir, { recursive: true });

    const file = `${dir}/data.bin`;
    const payload = new Uint8Array([0, 1, 2, 255, 128, 64]);
    await box.writeFile(file, payload, { overwrite: false });
    expect(await box.fileExists(file)).toBe(true);
    expect(await box.readFile(file)).toEqual(payload);

    // No-clobber rejects when destination exists.
    await expect(box.writeFile(file, new Uint8Array([9]), { overwrite: false })).rejects.toThrow();

    // Overwrite replaces atomically.
    const next = new Uint8Array([9, 8, 7]);
    await box.writeFile(file, next, { overwrite: true });
    expect(await box.readFile(file)).toEqual(next);

    const entries = await box.listFiles(dir);
    expect(entries.map((e) => e.name)).toEqual(["data.bin"]);

    await box.removeFile(dir, { recursive: true });
    expect(await box.fileExists(dir)).toBe(false);
    await box.destroy();
  });

  test("supports resources selection, allowlist validation, and public previews", async () => {
    const fixture = await setupFixture();
    const adapter = createRenderAdapter({ baseUrl: fixture.baseUrl, pollIntervalMs: 5 });

    // Oversized resource minimums reject before provider IO.
    await expect(
      Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
          resources: { vcpus: 64 },
        },
      }),
    ).rejects.toThrow(/32 vCPU/);

    // Protected preview rejects before provider IO.
    await expect(
      Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
          preview: { access: "protected" },
        },
      }),
    ).rejects.toThrow(/public only/i);

    // Allowlist with CIDR rejects before provider IO.
    await expect(
      Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
          network: { allow: ["10.0.0.0/8"] },
        },
      }),
    ).rejects.toThrow(/host names only/i);

    // Valid allowlist + resources + public preview.
    const client = trackClient(
      await Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
          resources: { vcpus: 2, memoryMiB: 3000 },
          network: { allow: ["api.github.com", "*.npmjs.org"] },
          preview: { access: "public", ports: [3000] },
        },
      }),
    );

    const box = await client.sandboxes.create();

    expect(fixture.lastCreateNetworkPolicy()).toEqual({
      type: "allow-list",
      rules: [
        { domain: "*.npmjs.org", protocol: "https" },
        { domain: "api.github.com", protocol: "https" },
      ],
    });

    // Mismatched allowlist returned by provider fails closed.
    fixture.setTamperNextCreateAllowlist();
    await expect(client.sandboxes.create()).rejects.toThrow(/network policy/i);

    const info = await box.inspect();
    expect(info?.resources).toEqual({ status: "known", value: { vcpus: 2, memoryMiB: 4096 } });

    const preview = await box.preview(3000);
    expect(preview.access).toBe("public");
    expect(preview.url).toMatch(/^https:\/\//);

    await expect(box.preview(8080)).rejects.toThrow();
    await box.destroy();
  });

  test("supports suspend/resume, snapshots, and OCI image imports", async () => {
    const fixture = await setupFixture();
    const adapter = createRenderAdapter({ baseUrl: fixture.baseUrl, pollIntervalMs: 5 });

    const client = trackClient(
      await Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
        },
      }),
    );

    // OCI image import + create from imported image.
    const built = await client.images.build({
      source: Image.oci("docker.io/library/python:3.12-slim"),
    });

    const box = await client.sandboxes.create({
      environment: Image.prepared(built.reference.nativeId),
    });

    const listedImages = await client.images.list();
    expect(listedImages.items.length).toBe(1);

    // Suspend and resume. Resuming restarts Render's timeout, so the first deadline no longer holds.
    expect((await box.inspect()).expires.status).toBe("known");
    const suspended = await box.suspend();
    expect(suspended.preserve).toBe("filesystem+memory");
    expect((await box.inspect()).expires.status).toBe("unknown");
    const resumed = await box.resume();
    expect(resumed.execution).toBe("resumed");
    expect((await box.inspect()).expires.status).toBe("unknown");

    // Snapshot capture, inspect, list, restore, delete.
    const snap = await box.snapshot();
    expect(snap.capture.preserve).toBe("filesystem");
    const snapHandle = await client.snapshots.get(snap.snapshot.reference);
    const inspected = await snapHandle.inspect();
    expect(inspected.state).toBe("ready");

    const restored = await snapHandle.restore();
    expect(restored.id).not.toBe(box.id);

    await restored.destroy();
    await box.destroy();
    await snapHandle.delete();
    await (await client.images.get(listedImages.items[0]!.reference)).delete();
  });

  test("processes support start, status, signals, and reopen", async () => {
    const fixture = await setupFixture();
    const adapter = createRenderAdapter({ baseUrl: fixture.baseUrl, pollIntervalMs: 10 });

    const client = trackClient(
      await Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
        },
      }),
    );

    const box = await client.sandboxes.create();
    const chunks: string[] = [];

    const proc = await box.processes.start({
      command: { kind: "argv", argv: ["sh", "-c", "echo hi; sleep 0.05; echo bye"] },
      output: { mode: "stream" },
    });

    for await (const chunk of proc.output()) {
      chunks.push(chunk.text);
    }

    const exit = await proc.wait();
    expect(exit.exitCode).toBe(0);
    expect(chunks.join("")).toBe("hi\nbye\n");

    const sleeper = await box.processes.start({
      command: { kind: "argv", argv: ["sleep", "30"] },
    });

    const status = await sleeper.status();
    expect(status.state).toBe("running");
    await sleeper.signal("SIGKILL");
    const killed = await sleeper.wait();
    expect(killed.exitCode).not.toBe(0);

    await box.destroy();
  });

  test("rejects unsupported create inputs before provider IO and rejects scope mismatches", async () => {
    const fixture = await setupFixture();
    const adapter = createRenderAdapter({ baseUrl: fixture.baseUrl, pollIntervalMs: 5 });

    const primaryClient = trackClient(
      await Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
        },
      }),
    );

    const beforeCreates = fixture.counters().httpCreates;

    // Labels are unsupported and must fail before provider IO.
    await expect(primaryClient.sandboxes.create({ labels: { team: "infra" } })).rejects.toThrow();

    // Wrong region must fail before provider IO.
    await expect(primaryClient.sandboxes.create({ region: "frankfurt" })).rejects.toThrow();

    // Render suspends idle sandboxes, but a request to an exposed port does not wake them.
    expect((await primaryClient.capabilities()).idle).toMatchObject({ wakeOnRequest: false });
    await expect(
      primaryClient.sandboxes.create({ lifecycle: { idleSeconds: 600, wakeOnRequest: true } }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(
      primaryClient.sandboxes.create({ lifecycle: { idleSeconds: 60 } }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });

    expect(fixture.counters().httpCreates).toBe(beforeCreates);

    const idle = await primaryClient.sandboxes.create({
      lifecycle: { idleSeconds: 600, lifetimeSeconds: null },
    });

    expect((await idle.inspect()).expires).toEqual({ status: "none" });
    expect((await idle.inspect()).idleStop).toMatchObject({
      status: "known",
      value: { seconds: 600, wakesOnRequest: false },
    });
    await idle.destroy();

    // Scope mismatch on reopen: sandbox created in alternate scope cannot be reopened in primary.
    const alternateClient = trackClient(
      await Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.alternate.apiKey },
        config: {
          workspaceId: fixture.alternate.workspaceId,
          sandboxGroupId: fixture.alternate.groupId,
        },
      }),
    );

    const altBox = await alternateClient.sandboxes.create();
    const altRef = altBox.reference!;
    await expect(primaryClient.sandboxes.get(altRef)).rejects.toThrow();

    // Key rotation within the same scope preserves reopening.
    const primaryBox = await primaryClient.sandboxes.create();
    const primaryRef = primaryBox.reference!;

    const rotatedClient = trackClient(
      await Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.rotatedApiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
        },
      }),
    );

    const reopened = await rotatedClient.sandboxes.get(primaryRef);
    expect(reopened.id).toBe(primaryBox.id);

    // Running past the first deadline means another connection suspended and resumed it.
    expect((await reopened.inspect()).expires.status).toBe("known");

    try {
      setSystemTime(Date.now() + 901_000);
      expect((await reopened.inspect()).expires.status).toBe("unknown");
    } finally {
      setSystemTime();
    }

    // sandboxList returns reopenable references, labels: null, and createdAt.
    const listed = await rotatedClient.sandboxes.list();
    expect(listed.items.some((item) => item.id === primaryBox.id)).toBe(true);
    const found = listed.items.find((item) => item.id === primaryBox.id)!;
    expect(found.labels).toBeNull();
    expect(found.createdAt).toBeTruthy();

    await primaryBox.destroy();
    await altBox.destroy();
  });

  test("handles async creation polling without replay, detects tampered network policy, and handles malformed exec", async () => {
    const fixture = await setupFixture();

    const adapter = createRenderAdapter({
      baseUrl: fixture.baseUrl,
      pollIntervalMs: 5,
      settleTimeoutMs: 500,
    });

    const client = trackClient(
      await Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
          network: "blocked",
        },
      }),
    );

    const beforeAsyncHttp = fixture.counters().httpCreates;
    const beforeAsyncCreate = fixture.counters().create;
    fixture.setCreateAsyncPolls(2);
    const box = await client.sandboxes.create();
    expect(fixture.counters().httpCreates - beforeAsyncHttp).toBe(1);
    expect(fixture.counters().create - beforeAsyncCreate).toBe(1);
    fixture.setCreateAsyncPolls(0);

    // Malformed exec wrapper output fails without fabricating exit code.
    fixture.setCorruptNextExecOutput();
    await expect(box.exec(["echo", "ok"])).rejects.toThrow();

    // Tampered network policy on create fails closed.
    fixture.setTamperNextCreateNetworkPolicy();
    await expect(client.sandboxes.create()).rejects.toThrow();

    await box.destroy();
  });

  test("supports runtime snapshots, plan mismatch rejection, and serialized snapshot reopen after source deletion", async () => {
    const fixture = await setupFixture();
    const adapter = createRenderAdapter({ baseUrl: fixture.baseUrl, pollIntervalMs: 5 });

    const client2c = trackClient(
      await Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
          resources: { vcpus: 2 },
          snapshot: { kind: "runtime" },
        },
      }),
    );

    const source = await client2c.sandboxes.create();
    const captured = await source.snapshot();
    expect(captured.capture.preserve).toBe("filesystem+memory");
    expect(captured.capture.restoreExecution).toBe("resume");
    const inspectedSnap = await captured.snapshot.inspect();
    expect(inspectedSnap.restore.resources).toBe(false);

    // Serialize snapshot reference and destroy source sandbox before reopening.
    const serialized = JSON.parse(JSON.stringify(captured.snapshot.reference));
    await source.destroy();

    // Restoring a runtime snapshot onto a different plan fails before create IO.
    const client4c = trackClient(
      await Beachside.connect({
        adapter,
        credentials: { apiKey: fixture.primary.apiKey },
        config: {
          workspaceId: fixture.primary.workspaceId,
          sandboxGroupId: fixture.primary.groupId,
          resources: { vcpus: 4 },
        },
      }),
    );

    const createsBefore = fixture.counters().httpCreates;
    const snapOn4c = await client4c.snapshots.get(serialized);
    await expect(snapOn4c.restore()).rejects.toThrow(/requires plan 2c-4g/);
    expect(fixture.counters().httpCreates).toBe(createsBefore);

    // Reopen on matching plan restores successfully after source deletion.
    const snapOn2c = await client2c.snapshots.get(serialized);
    const restored = await snapOn2c.restore();
    expect(restored.id).not.toBe(source.id);

    await restored.destroy();
    await snapOn2c.delete();
  });
});
