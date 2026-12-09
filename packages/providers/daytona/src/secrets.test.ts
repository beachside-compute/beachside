import { expect, test } from "bun:test";
import { Image, Beachside, secret } from "beachside";
import { createDaytonaAdapter } from "./adapter";

const KEY = "CANARY-daytona-brokered-key";

const DESCRIPTION = "Beachside brokered secret; deleted with its sandbox";

type StoredSecret = {
  id: string;
  name: string;
  value: string;
  hosts: string[];
  description: string;
  createdAt: string;
};

function fixture(options: { rejectSandbox?: boolean } = {}) {
  const secrets = new Map<string, StoredSecret>();

  const sandboxBodies: {
    name: string;
    env?: Record<string, string>;
    secrets?: Record<string, string>[];
  }[] = [];

  const deleted: string[] = [];

  const fetchImpl: typeof fetch = Object.assign(
    async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(request));
      const method = init?.method ?? "GET";

      if (url.pathname === "/api/api-keys/current")
        return Response.json({ organizationId: "org-1" });

      if (url.pathname === "/api/regions")
        return Response.json([{ id: "us", name: "US", regionType: "shared" }]);

      if (url.pathname === "/api/organizations/org-1")
        return Response.json({ id: "org-1", sandboxLimitedNetworkEgress: false });

      if (url.pathname === "/api/snapshots/snap-1")
        return Response.json({
          id: "snap-1",
          name: "snap-1",
          imageName: "alpine:3.21",
          organizationId: "org-1",
          state: "active",
          regionIds: ["us"],
          sandboxClass: "container",
        });

      if (url.pathname === "/api/secret" && method === "POST") {
        const body = JSON.parse(String(init?.body));
        const id = `sec-${secrets.size + deleted.length + 1}`;
        secrets.set(id, { id, createdAt: new Date().toISOString(), ...body });

        return Response.json({ id, name: body.name, hosts: body.hosts });
      }

      if (url.pathname === "/api/secret/paginated") {
        const name = url.searchParams.get("name") ?? "";

        return Response.json({
          items: [...secrets.values()].flatMap(({ value: _value, ...item }) =>
            item.name.includes(name) ? [item] : [],
          ),
          nextCursor: null,
        });
      }

      if (url.pathname.startsWith("/api/secret/") && method === "DELETE") {
        const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
        deleted.push(id);
        secrets.delete(id);

        return new Response(null, { status: 204 });
      }

      if (url.pathname.startsWith("/api/sandbox/beachside-orphan") && method === "GET")
        return Response.json({ message: "not found" }, { status: 404 });

      if (url.pathname === "/api/sandbox/beachside-alive" && method === "GET")
        return Response.json({ id: "alive", name: "beachside-alive" });

      if (url.pathname === "/api/sandbox" && method === "POST") {
        const body = JSON.parse(String(init?.body));
        sandboxBodies.push(body);

        if (options.rejectSandbox)
          return Response.json({ message: `quota exceeded ${KEY}` }, { status: 403 });

        return Response.json({
          id: "native-1",
          name: body.name,
          organizationId: "org-1",
          target: "us",
          state: "started",
          networkBlockAll: false,
          public: false,
          labels: body.labels,
        });
      }

      throw new Error(`Unexpected fixture request ${method} ${url.pathname}`);
    },
    { preconnect: fetch.preconnect },
  );

  const connect = () =>
    Beachside.connect({
      adapter: createDaytonaAdapter(fetchImpl),
      config: { target: "us", network: "internet", environment: Image.prepared("snap-1") },
      credentials: { apiKey: "fixture-key" },
    });

  return { connect, secrets, sandboxBodies, deleted };
}

test("brokered secrets become per-sandbox Daytona secrets mounted as placeholders; only orphans are swept", async () => {
  const f = fixture();

  f.secrets.set("old", {
    id: "old",
    name: "beachside-orphan-OPENAI_API_KEY",
    value: "x",
    hosts: [],
    description: DESCRIPTION,
    createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
  });
  f.secrets.set("live", {
    id: "live",
    name: "beachside-alive-OPENAI_API_KEY",
    value: "x",
    hosts: [],
    description: DESCRIPTION,
    createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
  });
  const client = await f.connect();

  try {
    expect((await client.capabilities()).secrets?.brokered).toMatchObject({
      delivery: "placeholder",
      basicAuth: true,
    });

    await client.sandboxes.create({
      env: { MODE: "agent", GH_TOKEN: secret(KEY, { for: "github" }) },
    });

    expect(f.deleted).toEqual(["old"]);
    const [, stored] = [...f.secrets.values()];
    const body = f.sandboxBodies[0]!;
    expect(stored).toMatchObject({
      value: KEY,
      hosts: ["api.github.com", "github.com"],
      name: `${body.name}-GH_TOKEN`,
      description: DESCRIPTION,
    });
    expect(body.env).toEqual({ MODE: "agent" });
    expect(body.secrets).toEqual([{ GH_TOKEN: stored!.name }]);
    expect(JSON.stringify(body)).not.toContain(KEY);
  } finally {
    await client.close();
  }
});

test("a refused sandbox create deletes its secrets and never echoes the value", async () => {
  const f = fixture({ rejectSandbox: true });
  const client = await f.connect();

  try {
    let message = "";

    try {
      await client.sandboxes.create({ env: { K: secret(KEY, { for: "anthropic" }) } });
    } catch (error) {
      message = String(error);
    }

    expect(message).toContain("quota exceeded");
    expect(message).not.toContain(KEY);
    expect(f.secrets.size).toBe(0);
    expect(f.deleted).toEqual(["sec-1"]);
  } finally {
    await client.close();
  }
});
