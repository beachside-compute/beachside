import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { AdapterSandbox } from "beachside";
import { featureSupported, finishLive, liveEnabled, setupLive } from "./providers";

const enabled = liveEnabled && featureSupported("ssh");

function ephemeralEd25519PublicKey(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const raw = der.subarray(der.length - 32);
  const type = Buffer.from("ssh-ed25519");
  const typeLen = Buffer.alloc(4);
  typeLen.writeUInt32BE(type.length, 0);
  const keyLen = Buffer.alloc(4);
  keyLen.writeUInt32BE(raw.length, 0);
  const blob = Buffer.concat([typeLen, type, keyLen, raw]);

  return `ssh-ed25519 ${blob.toString("base64")} beachside-qual`;
}

describe("Beachside SSH access", () => {
  let fixture: Awaited<ReturnType<typeof setupLive>> | undefined;
  let box: AdapterSandbox;

  beforeAll(async () => {
    if (!enabled) return;
    fixture = await setupLive(["ssh-access"], { compute: 1, snapshots: 0, volumes: 0 });
    await fixture.resources.setup(async () => {
      await fixture!.resources.open();
      box = await fixture!.resources.create("ssh/source");
    });
  }, 96000);

  afterAll(async () => {
    if (fixture) await finishLive(fixture);
  }, 76000);

  (enabled ? test : test.skip)(
    "ssh-access",
    async () => {
      const t = fixture!.resources;
      const caps = await t.client.capabilities();
      expect(caps.ssh.status).toBe("supported");

      const needsKey = caps.ssh.status === "supported" && caps.ssh.value.publicKey === "required";

      const target = await box.sshTarget(
        needsKey
          ? { publicKey: ephemeralEd25519PublicKey(), signal: t.signal }
          : { signal: t.signal },
      );

      expect(target.host.length).toBeGreaterThan(0);
      expect(target.port).toBeGreaterThan(0);
      expect(target.port).toBeLessThanOrEqual(65535);
      expect(target.username.length).toBeGreaterThan(0);

      t.at("ssh/owned-cleanup");
      await t.destroy("ssh/source");
    },
    241000,
  );
});
