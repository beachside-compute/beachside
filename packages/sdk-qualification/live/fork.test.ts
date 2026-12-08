import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AdapterSandbox } from "beachside";
import { featureSupported, finishLive, liveEnabled, setupLive } from "./providers";

const enabled = liveEnabled && featureSupported("fork");

describe("Beachside sandbox fork", () => {
  let fixture: Awaited<ReturnType<typeof setupLive>> | undefined;
  let source: AdapterSandbox;

  beforeAll(async () => {
    if (!enabled) return;
    fixture = await setupLive(["sandbox-fork"], { compute: 2, snapshots: 0, volumes: 0 });
    await fixture.resources.setup(async () => {
      await fixture!.resources.open();
      source = await fixture!.resources.create("fork/source");
    });
  }, 96000);

  afterAll(async () => {
    if (fixture) await finishLive(fixture);
  }, 76000);

  (enabled ? test : test.skip)(
    "sandbox-fork",
    async () => {
      const t = fixture!.resources;
      const caps = await t.client.capabilities();
      expect(caps.fork.status).toBe("supported");

      const markerPath = `${fixture!.fileRoot}/beachside-fork-${t.ledger.runId}.txt`;
      const sourceBytes = new TextEncoder().encode(`source-${t.ledger.runId}`);
      await source.writeFile(markerPath, sourceBytes, { overwrite: true, signal: t.signal });

      const forked = await source.fork(undefined, { signal: t.signal });

      try {
        expect(forked.id).not.toBe(source.id);
        expect(forked.reference).toBeTruthy();

        const readFromFork = await forked.readFile(markerPath, { signal: t.signal });
        expect(new TextDecoder().decode(readFromFork)).toBe(`source-${t.ledger.runId}`);

        // Subsequent writes in the fork must not mutate the source sandbox.
        const forkOnlyPath = `${fixture!.fileRoot}/beachside-fork-only-${t.ledger.runId}.txt`;
        await forked.writeFile(forkOnlyPath, new TextEncoder().encode("fork-only"), {
          overwrite: true,
          signal: t.signal,
        });
        expect(
          new TextDecoder().decode(await forked.readFile(forkOnlyPath, { signal: t.signal })),
        ).toBe("fork-only");

        const sourceCheck = await source.exec(["/bin/sh", "-c", `test ! -e '${forkOnlyPath}'`], {
          signal: t.signal,
        });

        expect(sourceCheck.exitCode).toBe(0);
      } finally {
        await forked.destroy();
      }

      t.at("fork/owned-cleanup");
      await t.destroy("fork/source");
    },
    241000,
  );
});
