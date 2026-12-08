import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AdapterSandbox } from "beachside";
import { featureSupported, finishLive, liveEnabled, setupLive } from "./providers";

const enabled = liveEnabled && featureSupported("labels");

describe("Beachside create-time labels", () => {
  let fixture: Awaited<ReturnType<typeof setupLive>> | undefined;
  let box: AdapterSandbox;

  beforeAll(async () => {
    if (!enabled) return;
    fixture = await setupLive(["sandbox-labels"], { compute: 1, snapshots: 0, volumes: 0 });
    await fixture.resources.setup(async () => {
      await fixture!.resources.open();
      box = await fixture!.resources.create(
        "labels/source",
        undefined,
        undefined,
        undefined,
        undefined,
        { beachside_qual: fixture!.resources.ledger.runId },
      );
    });
  }, 96000);

  afterAll(async () => {
    if (fixture) await finishLive(fixture);
  }, 76000);

  (enabled ? test : test.skip)(
    "sandbox-labels",
    async () => {
      const t = fixture!.resources;
      const runId = t.ledger.runId;

      try {
        const page = await t.client.sandboxes.list({ limit: 50 });
        const listed = page.items.find((item) => item.id === box.id);

        expect(listed).toBeDefined();
        expect(listed?.labels).toEqual(expect.objectContaining({ beachside_qual: runId }));
      } finally {
        t.at("labels/owned-cleanup");
        await t.destroy("labels/source");
      }
    },
    241000,
  );
});
