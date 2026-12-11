import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResourceReference } from "beachside";
import { StateClient } from "beachside/reporting";
import { z } from "zod";
import golden from "../../sdk/test/fixtures/cloud-contracts.golden.json";
import { Me } from "../src/cloud-auth";
import { CloudStateStore } from "../src/cloud-store";
import {
  OrgConfigBundle,
  OrgEnvSetSchema,
  OrgProfileSchema,
  OrgSettingsSchema,
  OrgSetupSchema,
  parseOrgConfigBundle,
} from "../src/org-config";
import { StepConfig } from "../src/setups";
import { FsStateStore, ImageRecord, SandboxRecord, SnapshotRecord } from "../src/store";

const JsonObject = z.record(z.string(), z.json());
const PutRecordBody = z.object({ record: JsonObject });

describe("cloud contract golden fixtures (CLI)", () => {
  test("accepts canonical CLI sandbox, image, and snapshot write payloads", () => {
    for (const entry of golden.observedSandboxWrites.validCli) {
      const parsed = SandboxRecord.safeParse(entry.value);
      expect(parsed.success, `valid CLI sandbox ${entry.name}`).toBe(true);

      if (parsed.success && parsed.data.reference) {
        expect(ResourceReference.safeParse(parsed.data.reference).success).toBe(true);
      }
    }

    for (const entry of golden.stateRecords.validImages) {
      expect(ImageRecord.safeParse(entry.value).success, `valid image ${entry.name}`).toBe(true);
    }

    for (const entry of golden.stateRecords.validSnapshots) {
      expect(SnapshotRecord.safeParse(entry.value).success, `valid snapshot ${entry.name}`).toBe(
        true,
      );
    }
  });

  test("CloudStateStore reads future SDK, CLI, image, and snapshot records tolerantly and preserves unknown fields on update", async () => {
    const stored = new Map<string, { id: string; record: unknown; version: string }>([
      ["sandbox/sdk-ref", golden.tolerantReads.stateGetSdk],
      ["sandbox/cli-ref", golden.tolerantReads.stateGetCli],
      ["image/node-22", golden.tolerantReads.stateGetImage],
      ["snapshot/cache-base-1", golden.tolerantReads.stateGetSnapshot],
    ]);

    const puts: Array<{ path: string; body: unknown }> = [];

    const fetcher: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(String(input));

        const match = /^\/api\/orgs\/[^/]+\/state\/(sandbox|image|snapshot)\/([^/]+)$/.exec(
          url.pathname,
        );

        if (!match) return Response.json({ error: { code: "not_found" } }, { status: 404 });
        const key = `${match[1]}/${match[2]}`;

        if ((init.method ?? "GET") === "GET") {
          const row = stored.get(key);

          return row
            ? Response.json(row)
            : Response.json({ error: { code: "not_found" } }, { status: 404 });
        }

        if (init.method === "PUT") {
          const parsedBody: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
          puts.push({ path: url.pathname, body: parsedBody });
          const prev = stored.get(key);

          return Response.json({
            id: prev?.id ?? "sbx_0123456789abcdefghij",
            version: "ver_updated",
          });
        }

        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      },
      { preconnect: fetch.preconnect },
    );

    const store = new CloudStateStore(
      new StateClient({
        url: "https://cloud.example.com",
        org: "org_0123456789abcdefghij",
        token: () => "tok",
        retry: { attempts: 1, timeoutMs: 2000, budgetMs: 2000, backoffMs: [1] },
        fetch: fetcher,
      }),
    );

    // 1. Future SDK sandbox record projects cleanly and yields a strict-valid adapter reference.
    const sdkEntry = await store.get("sandbox", "sdk-ref");

    expect(sdkEntry).not.toBeNull();

    if (!sdkEntry) throw new Error("expected sdkEntry");
    expect(sdkEntry.record.profile).toBe("boxd");
    expect(sdkEntry.record.cloudId).toBe(golden.tolerantReads.stateGetSdk.id);
    expect(ResourceReference.safeParse(sdkEntry.record.reference).success).toBe(true);
    expect(JsonObject.parse(sdkEntry.record).futureRecordField).toEqual({
      nested: true,
    });

    // 2. Future CLI sandbox record preserves unknown fields across read-modify-write update,
    //    while stripping unknown keys from adapter reference/scope/authority.
    const cliEntry = await store.get("sandbox", "cli-ref");

    expect(cliEntry).not.toBeNull();

    if (!cliEntry) throw new Error("expected cliEntry");
    expect(ResourceReference.safeParse(cliEntry.record.reference).success).toBe(true);
    expect(JsonObject.parse(cliEntry.record).futureRecordField).toBe("preserve-across-rmw");
    expect(JsonObject.parse(cliEntry.record.setup).futureSetupField).toBe("kept");
    expect(JsonObject.parse(cliEntry.record.addons?.[0]).futureAddonField).toBe("kept");
    expect(JsonObject.parse(cliEntry.record.grant).futureGrantField).toBe("kept");
    expect(JsonObject.parse(cliEntry.record.board).futureBoardField).toBe("kept");
    expect(JsonObject.parse(cliEntry.record.config).futureConfigField).toBe("kept");

    await store.update(
      "sandbox",
      "cli-ref",
      { ...cliEntry.record, status: "suspended" },
      cliEntry.version,
    );

    expect(puts).toHaveLength(1);
    const writtenRecord = PutRecordBody.parse(puts[0]?.body).record;
    expect(writtenRecord.status).toBe("suspended");
    expect(writtenRecord.futureRecordField).toBe("preserve-across-rmw");
    expect(JsonObject.parse(writtenRecord.setup).futureSetupField).toBe("kept");

    // 3. Future image and snapshot records read cleanly and strip unknown keys from reference/scope.
    const imgEntry = await store.get("image", "node-22");

    expect(imgEntry).not.toBeNull();

    if (!imgEntry) throw new Error("expected imgEntry");
    expect(JsonObject.parse(imgEntry.record).futureImageField).toBe("preserve-across-rmw");
    expect(ResourceReference.safeParse(imgEntry.record.reference).success).toBe(true);
    expect("futureScopeField" in JsonObject.parse(imgEntry.record.prepared?.scope)).toBe(false);

    const snapEntry = await store.get("snapshot", "cache-base-1");

    expect(snapEntry).not.toBeNull();

    if (!snapEntry) throw new Error("expected snapEntry");
    expect(JsonObject.parse(snapEntry.record).futureSnapshotField).toBe("preserve-across-rmw");
    expect(JsonObject.parse(snapEntry.record.cache).futureCacheField).toBe("kept");
    expect(ResourceReference.safeParse(snapEntry.record.reference).success).toBe(true);
  });

  test("FsStateStore preserves unknown fields across local read-modify-write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "beachside-contracts-fs-"));

    try {
      const store = new FsStateStore(dir);
      const parsed = SandboxRecord.parse(golden.tolerantReads.stateGetCli.record);

      const { version } = await store.create("sandbox", "dev-box", parsed);
      const loaded = await store.get("sandbox", "dev-box");

      if (!loaded) throw new Error("expected loaded record");
      expect(JsonObject.parse(loaded.record).futureRecordField).toBe("preserve-across-rmw");

      await store.update("sandbox", "dev-box", { ...loaded.record, status: "suspended" }, version);
      const updated = await store.get("sandbox", "dev-box");

      if (!updated) throw new Error("expected updated record");
      expect(updated.record.status).toBe("suspended");
      expect(JsonObject.parse(updated.record).futureRecordField).toBe("preserve-across-rmw");

      // A newer CLI stamping a `version` field on local/project pins must not trigger STORE_INVALID.
      const withStampedLocalPin = SandboxRecord.safeParse({
        ...golden.tolerantReads.stateGetCli.record,
        config: {
          profile: { name: "local-boxd", source: "local", version: 1 },
          setups: [
            { name: "local-tweaks", source: "local", version: 2 },
            { name: "repo", source: "project", version: 3 },
          ],
          envSets: [{ name: "local-env", source: "local", version: 4 }],
        },
      });

      expect(withStampedLocalPin.success).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("OrgConfigBundle read parsing tolerates unknown Cloud fields while push schemas stay strict", () => {
    const bundle = golden.tolerantReads.orgConfigBundle;

    const expectedSetupBody = {
      setup: [
        "echo hello",
        { run: "bun --version", name: "check-bun" },
        {
          parallel: ["node --version", { script: "echo ok\n", name: "check-script" }],
          name: "parallel-checks",
        },
      ],
      cache: {
        maxAge: "7d",
        files: ["package.json"],
      },
    };

    // Direct schema parse and lenient HTTP bundle parser both keep every entry intact
    // and strip unknown step/cache fields so strict StepConfig / toStep validation succeeds.
    const direct = OrgConfigBundle.safeParse(bundle);

    expect(direct.success).toBe(true);
    expect(direct.data?.profiles["dev-boxd"]?.body.provider).toBe("boxd");
    expect(direct.data?.setups.base?.body).toEqual(expectedSetupBody);
    expect(direct.data?.env.staging?.body.values.ANTHROPIC_API_KEY?.kind).toBe("ref");
    expect(direct.data?.settings.body).toEqual({
      defaultProfile: "dev-boxd",
      maxSandboxes: 10,
      trace: true,
    });

    const parsed = parseOrgConfigBundle(z.json().parse(bundle));

    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed?.profiles ?? {})).toEqual(["dev-boxd"]);
    expect(Object.keys(parsed?.setups ?? {})).toEqual(["base"]);
    expect(parsed?.setups.base?.body).toEqual(expectedSetupBody);

    for (const step of parsed?.setups.base?.body.setup ?? []) {
      expect(StepConfig.safeParse(step).success).toBe(true);
    }

    expect(Object.keys(parsed?.env ?? {})).toEqual(["staging"]);
    expect(parsed?.settings.body.defaultProfile).toBe("dev-boxd");
    expect(parsed?.settings.body.maxSandboxes).toBe(10);
    expect(parseOrgConfigBundle({ notAnOrgId: 1 })).toBeNull();

    // Strict write/push validation MUST continue rejecting those extra unknown fields.
    expect(OrgProfileSchema.safeParse(bundle.profiles["dev-boxd"].body).success).toBe(false);
    expect(OrgSetupSchema.safeParse(bundle.setups.base.body).success).toBe(false);
    expect(OrgEnvSetSchema.safeParse(bundle.env.staging.body).success).toBe(false);
    expect(OrgSettingsSchema.safeParse(bundle.settings.body).success).toBe(false);
  });

  test("cloud-auth Me schema tolerates extra fields and future org roles", () => {
    const parsed = Me.safeParse(golden.tolerantReads.me);

    expect(parsed.success).toBe(true);
    expect(parsed.data?.orgs[0]?.role).toBe("future-admin");
    expect(parsed.data?.orgs[0]?.slug).toBe("acme");
  });
});
