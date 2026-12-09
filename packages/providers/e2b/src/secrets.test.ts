import { expect, test } from "bun:test";
import { Beachside, secret } from "beachside";
import { SecretError } from "e2b";
import { createE2BAdapter } from "./index";
import { secretRejection } from "./transport";
import type { E2BRecord, E2BTransport } from "./transport";

const KEY = "CANARY-e2b-brokered-key";

const fill = (name: string) => `\${e2b.secrets.${name}}`;

function fixture() {
  const creates: Parameters<E2BTransport["create"]>[0][] = [];
  const records = new Map<string, E2BRecord>();

  const undeletable = new Set<string>();

  const stored = new Map<
    string,
    { value: string; metadata: Record<string, string>; createdAt: Date }
  >();

  const transport: E2BTransport = {
    async verifyAuth() {},
    async verifyTeam() {},
    async verifyTemplate(_team, id) {
      return id;
    },
    async buildImage() {
      throw new Error("No build expected");
    },
    async findBuild() {
      return null;
    },
    async create(input) {
      creates.push(input);
      const id = `sandbox${records.size}`;
      records.set(id, {
        id,
        templateId: "base",
        metadata: input.metadata,
        state: "running",
        allowPublicTraffic: input.allowPublicTraffic,
      });

      return id;
    },
    async get(id) {
      return records.get(id) ?? null;
    },
    async list(metadata) {
      return {
        items: [...records.values()].filter((record) =>
          Object.entries(metadata).every(([key, value]) => record.metadata[key] === value),
        ),
      };
    },
    async kill(id) {
      return records.delete(id);
    },
    async run() {
      return "";
    },
    async read() {
      return { bytes: new Uint8Array(), truncated: false };
    },
    async write() {},
    async remove() {},
    close() {},
    secrets: {
      async create(name, value, metadata) {
        stored.set(name, { value, metadata, createdAt: new Date() });
      },
      async list() {
        return [...stored].map(([name, item]) => ({ name, ...item }));
      },
      async destroy(name) {
        if (undeletable.has(name)) throw new Error("E2B unavailable");

        return stored.delete(name);
      },
      fill,
    },
  };

  return { creates, stored, undeletable, transport };
}

test("brokered secrets are E2B secrets the rules reference; destroy and the sweep remove them", async () => {
  const f = fixture();

  f.stored.set("beachside_orphan_0", {
    value: "old",
    metadata: { beachside_secrets: "orphan" },
    createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
  });

  const client = await Beachside.connect({
    adapter: createE2BAdapter(() => f.transport),
    config: {},
    credentials: { apiKey: "private-key" },
  });

  try {
    expect((await client.capabilities()).secrets?.brokered).toMatchObject({ delivery: "header" });

    const box = await client.sandboxes.create({
      env: { MODE: "x", GH_TOKEN: secret(KEY, { for: "github" }) },
    });

    expect(f.stored.has("beachside_orphan_0")).toBe(false);
    const names = [...f.stored.keys()];
    expect([...f.stored.values()].map((item) => item.value)).toEqual([
      KEY,
      btoa(`x-access-token:${KEY}`),
    ]);

    const request = f.creates[0]!;
    expect(request.env).toEqual({ MODE: "x", GH_TOKEN: "beachside:GH_TOKEN" });
    expect(request.headerRules).toEqual(
      new Map([
        ["api.github.com", { authorization: `Bearer ${fill(names[0]!)}` }],
        ["github.com", { authorization: `Basic ${fill(names[1]!)}` }],
      ]),
    );
    expect(JSON.stringify([request.env, request.metadata, box.reference])).not.toContain(KEY);

    await box.destroy();
    expect(f.stored.size).toBe(0);
  } finally {
    await client.close();
  }
});

test("a secret E2B refuses is a rejection, never echoing the value", () => {
  const rejection = secretRejection(
    new SecretError(`409: secret exists ${KEY}`),
    "private-key",
    KEY,
  );

  expect(rejection?.code).toBe("CONFLICT");
  expect(rejection?.message).not.toContain(KEY);
  expect(secretRejection(new Error("socket hang up"), "private-key", KEY)).toBeUndefined();
});

test("destroy reports a secret it could not delete", async () => {
  const f = fixture();

  const client = await Beachside.connect({
    adapter: createE2BAdapter(() => f.transport),
    config: {},
    credentials: { apiKey: "private-key" },
  });

  try {
    const box = await client.sandboxes.create({
      env: { K: secret(KEY, { hosts: ["api.example.com"] }) },
    });

    const [name] = f.stored.keys();
    f.undeletable.add(name!);

    expect((await box.destroy()).retainedResources).toContain(`e2b:secret:${name}`);
  } finally {
    await client.close();
  }
});
