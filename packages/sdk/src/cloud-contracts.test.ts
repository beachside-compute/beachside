import { describe, expect, test } from "bun:test";
import golden from "../test/fixtures/cloud-contracts.golden.json";
import {
  createGitHubOidcTokenProvider,
  MAX_STATE_RECORD_BYTES,
  ObservedSandboxRecord,
  ObservedSandboxRecordRead,
  observedReference,
  sandboxUsage,
  StateClient,
  StateRecordPayload,
  TraceIngestToken,
} from "./reporting";

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fetcher: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init),
    { preconnect: fetch.preconnect },
  );

  return fetcher;
}

describe("cloud contract golden fixtures (SDK)", () => {
  test("validates canonical SDK write payloads strictly and rejects invalid writes", () => {
    for (const entry of golden.observedSandboxWrites.validSdk) {
      expect(
        ObservedSandboxRecord.safeParse(entry.value).success,
        `valid SDK write ${entry.name}`,
      ).toBe(true);
      expect(
        ObservedSandboxRecordRead.safeParse(entry.value).success,
        `valid SDK read ${entry.name}`,
      ).toBe(true);
      expect(
        StateRecordPayload.safeParse(entry.value).success,
        `valid StateRecordPayload ${entry.name}`,
      ).toBe(true);
    }

    for (const entry of golden.observedSandboxWrites.validCli) {
      expect(
        ObservedSandboxRecordRead.safeParse(entry.value).success,
        `CLI sandbox tolerant read ${entry.name}`,
      ).toBe(true);
      const payload = StateRecordPayload.safeParse(entry.value);
      expect(payload.success, `CLI sandbox StateRecordPayload ${entry.name}`).toBe(true);
      expect(payload.data?.profile).toBe(entry.value.profile);
    }

    for (const entry of golden.observedSandboxWrites.invalid) {
      expect(
        ObservedSandboxRecord.safeParse(entry.value).success,
        `invalid write ${entry.name}`,
      ).toBe(false);
    }

    const oversized = {
      format: 1,
      kind: "sandbox",
      name: "sdk-oversized",
      status: "created",
      provider: "boxd",
      createdAt: "2026-12-04T15:00:00.000Z",
      labels: Object.fromEntries(
        Array.from({ length: 64 }, (_, i) => [
          `key_${String(i).padStart(2, "0")}`,
          "x".repeat(512),
        ]),
      ),
      reference: {
        version: 1,
        kind: "sandbox",
        provider: "boxd",
        scope: {
          authority: { kind: "org", id: "org_1" },
          partition: Object.fromEntries(
            Array.from({ length: 32 }, (_, i) => [
              `part_${String(i).padStart(2, "0")}`,
              "y".repeat(2048),
            ]),
          ),
        },
        nativeId: "vm_oversized",
        ownership: "verified-created",
      },
    };

    expect(new TextEncoder().encode(JSON.stringify(oversized)).length).toBeGreaterThan(
      MAX_STATE_RECORD_BYTES,
    );

    const oversizedResult = ObservedSandboxRecord.safeParse(oversized);

    expect(oversizedResult.success).toBe(false);

    if (!oversizedResult.success) {
      expect(oversizedResult.error.issues).toHaveLength(1);
      expect(oversizedResult.error.issues[0]?.message).toBe(
        "Record payload exceeds the 64 KiB limit.",
      );
    }
  });

  test("observedReference and sandboxUsage strip unknown fields cleanly instead of dropping values", () => {
    const ref = observedReference({
      version: 1,
      kind: "sandbox",
      provider: "boxd",
      scope: {
        authority: { kind: "org", id: "org_1", futureAuthField: true },
        partition: { zone: "us-east-1a" },
        futureScopeField: "v2",
      },
      nativeId: "vm_1",
      ownership: "verified-created",
      receipt: '{"operation":"op_1","submission":"sub_1"}',
    });

    expect(ref).toEqual({
      version: 1,
      kind: "sandbox",
      provider: "boxd",
      scope: {
        authority: { kind: "org", id: "org_1" },
        partition: { zone: "us-east-1a" },
      },
      nativeId: "vm_1",
      ownership: "verified-created",
      receipt: '{"operation":"op_1","submission":"sub_1"}',
    });

    expect(
      observedReference({
        version: 1,
        kind: "sandbox",
        provider: "boxd",
        scope: {
          authority: { kind: "org", id: "org_1" },
          partition: { zone: "us-east-1a" },
        },
        nativeId: "vm_1",
        ownership: "verified-created",
        receipt: "r".repeat(4097),
      }),
    ).toBeNull();

    const observedWithExtra = { vcpus: 4, memoryMiB: 8192, diskGiB: 50 };

    expect(
      sandboxUsage({
        observed: { status: "known", value: observedWithExtra },
        region: "us-east-1a",
      }),
    ).toEqual({
      resources: { vcpus: 4, memoryMiB: 8192 },
      region: "us-east-1a",
    });
  });

  test("tokenInfo returns a scoped organization key's stable audit ID", async () => {
    const client = new StateClient({
      url: "https://cloud.example.com",
      org: "org_0123456789abcdefghij",
      token: () => "bst_test",
      fetch: fakeFetch(() => Response.json(golden.tolerantReads.inboxTokenInfo)),
    });

    expect(await client.tokenInfo()).toEqual(golden.tolerantReads.inboxTokenInfo);
  });

  test("StateClient read paths accept every Cloud response envelope with extra future fields", async () => {
    const client = new StateClient({
      url: "https://cloud.example.com",
      org: "org_0123456789abcdefghij",
      token: () => "bst_test",
      retry: { attempts: 1, timeoutMs: 2000, budgetMs: 2000, backoffMs: [1] },
      fetch: fakeFetch((url) => {
        const path = new URL(url).pathname;

        if (path.endsWith("/state/sandbox/sdk-ref"))
          return Response.json(golden.tolerantReads.stateGetSdk);

        if (path.endsWith("/state/sandbox/cli-ref"))
          return Response.json(golden.tolerantReads.stateGetCli);

        if (path.endsWith("/state/image/node-22"))
          return Response.json(golden.tolerantReads.stateGetImage);

        if (path.endsWith("/state/snapshot/cache-base-1"))
          return Response.json(golden.tolerantReads.stateGetSnapshot);

        if (path.endsWith("/fleet")) return Response.json(golden.tolerantReads.fleet);

        if (path.endsWith("/traces/tokens"))
          return Response.json(golden.tolerantReads.traceToken, { status: 201 });

        if (path === "/api/token") return Response.json(golden.tolerantReads.tokenInfo);

        if (path.endsWith("/config/settings"))
          return Response.json(golden.tolerantReads.orgSettings);

        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      }),
    });

    // StateClient.get tolerates extra envelope, record, reference, scope, authority, and resources fields.
    const sdkGot = await client.get("sandbox", "sdk-ref");

    expect(sdkGot?.id).toBe(golden.tolerantReads.stateGetSdk.id);
    expect(sdkGot?.record.name).toBe("api-worker");
    expect(sdkGot?.record.resources).toEqual({ vcpus: 2, memoryMiB: 4096 });
    expect(sdkGot?.record.reference?.nativeId).toBe("vm_12345");
    expect("futureRecordField" in (sdkGot?.record ?? {})).toBe(false);

    const cliGot = await client.get("sandbox", "cli-ref");

    expect(cliGot?.id).toBe(golden.tolerantReads.stateGetCli.id);
    expect(cliGot?.record.name).toBe("dev-box");
    expect(cliGot?.record.reference?.nativeId).toBe("vm_cli_1");

    // StateClient.getRecord preserves unknown fields across sandbox, image, and snapshot records.
    const rawSdk = await client.getRecord("sandbox", "sdk-ref");

    expect(rawSdk?.record.futureRecordField).toEqual({ nested: true });

    const rawCli = await client.getRecord("sandbox", "cli-ref");

    expect(rawCli?.record.futureRecordField).toBe("preserve-across-rmw");

    const rawImg = await client.getRecord("image", "node-22");

    expect(rawImg?.record.futureImageField).toBe("preserve-across-rmw");

    const rawSnap = await client.getRecord("snapshot", "cache-base-1");

    expect(rawSnap?.record.futureSnapshotField).toBe("preserve-across-rmw");

    // Fleet, traceToken, tokenInfo, orgSettings all tolerate extra future fields.
    const fleet = await client.fleet();

    expect(fleet.sandboxes).toHaveLength(1);
    expect(fleet.sandboxes[0]?.reference?.nativeId).toBe("vm_cli_1");

    const traceToken = await client.mintTraceToken({ sandboxId: "sbx_0123456789abcdefghij" });

    expect(traceToken.token).toBe(golden.tolerantReads.traceToken.token);
    expect(TraceIngestToken.safeParse(golden.tolerantReads.traceToken).success).toBe(true);

    const tokenInfo = await client.tokenInfo();

    expect(tokenInfo.id).toBeUndefined();
    expect(tokenInfo.role).toBe("future-role");
    expect(tokenInfo.org.slug).toBe("acme");

    const orgSettings = await client.orgSettings();

    expect(orgSettings.version).toBe(3);
    expect(orgSettings.body).toEqual({
      defaultProfile: "dev-boxd",
      maxSandboxes: 10,
      trace: true,
    });
  });

  test("GitHubOidcTokenProvider accepts future roles and extra fields on exchange", async () => {
    const provider = createGitHubOidcTokenProvider({
      url: "https://cloud.example.com",
      env: {
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.test/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-req-token",
      },
      retry: { attempts: 1, timeoutMs: 2000, budgetMs: 2000, backoffMs: [1] },
      now: () => Date.parse("2026-12-04T15:00:00.000Z"),
      fetch: fakeFetch((url) => {
        if (url.startsWith("https://oidc.github.test/token"))
          return Response.json({ value: "gh-jwt", futureOidcField: true });

        if (url === "https://cloud.example.com/api/auth/github-oidc")
          return Response.json(golden.tolerantReads.githubOidc);

        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      }),
    });

    const exchanged = await provider.exchange();

    expect(exchanged.token).toBe("bsw_test_workflow_token");
    expect(exchanged.role).toBe("future-ci-role");
    expect(exchanged.org.slug).toBe("acme");
    expect(exchanged.traceDefault).toBe(true);
  });
});
