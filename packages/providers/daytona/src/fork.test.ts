import { expect, test } from "bun:test";
import { Image, Beachside, type AdapterRecoveryReference } from "beachside";
import { createDaytonaAdapter } from "./adapter";

type NativeSandbox = {
  id: string;
  name: string;
  organizationId: string;
  target: string;
  state: string;
  sandboxClass?: string;
  labels: Record<string, string>;
  networkBlockAll: boolean;
  public: boolean;
  autoDestroyAt: string | null;
  autoStopInterval: number;
  autoPauseInterval?: number;
  autoDeleteInterval: number;
  volumes?: Array<{ volumeId: string; mountPath: string; subpath?: string }>;
};

function fixture() {
  const boxes = new Map<string, NativeSandbox>();
  const calls: string[] = [];
  let forkBody: { name?: string } | undefined;
  let forkStatus = 200;
  let forkDropAfterCreate = false;
  let forkPendingPolls = 0;

  const source: NativeSandbox = {
    id: "vm-source-1",
    name: "",
    organizationId: "org-1",
    target: "us",
    state: "started",
    sandboxClass: "linux-vm",
    labels: {},
    networkBlockAll: true,
    public: false,
    autoDestroyAt: "2026-10-01T01:00:00Z",
    autoStopInterval: 0,
    autoPauseInterval: 0,
    autoDeleteInterval: -1,
    volumes: [],
  };

  const fetcher: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);

      if (url.pathname === "/api/api-keys/current")
        return Response.json({ organizationId: "org-1" });

      if (url.pathname === "/api/regions")
        return Response.json([{ id: "us", name: "US", regionType: "shared" }]);

      if (url.pathname === "/api/organizations/org-1")
        return Response.json({ id: "org-1", sandboxLimitedNetworkEgress: false });

      if (url.pathname === "/api/snapshots/prepared-vm")
        return Response.json({
          id: "prepared-vm",
          organizationId: "org-1",
          state: "active",
          regionIds: ["us"],
          sandboxClass: "linux-vm",
        });

      if (url.pathname === "/api/sandbox" && method === "POST") {
        const body = JSON.parse(String(init?.body));
        Object.assign(source, body, { id: source.id, volumes: source.volumes });
        boxes.set(source.id, source);

        return Response.json(source);
      }

      if (url.pathname === "/api/sandbox" && method === "GET") {
        const name = url.searchParams.get("name");

        const items = [...boxes.values()].flatMap((box) =>
          !name || box.name === name
            ? [
                {
                  id: box.id,
                  name: box.name,
                  organizationId: box.organizationId,
                  target: box.target,
                  labels: box.labels,
                },
              ]
            : [],
        );

        return Response.json({ items });
      }

      const forkMatch = /^\/api\/sandbox\/([^/]+)\/fork$/.exec(url.pathname);

      if (forkMatch && method === "POST") {
        const parent = boxes.get(decodeURIComponent(forkMatch[1]!));
        forkBody = JSON.parse(String(init?.body));

        if (forkStatus !== 200)
          return Response.json({ message: "fork refused" }, { status: forkStatus });

        if (!parent) return Response.json({ message: "not found" }, { status: 404 });

        const forked: NativeSandbox = {
          ...structuredClone(parent),
          id: "vm-fork-1",
          name: forkBody?.name ?? "generated-fork",
          state: forkPendingPolls > 0 ? "starting" : "started",
        };

        boxes.set(forked.id, forked);

        if (forkDropAfterCreate) throw new TypeError("simulated mid-flight disconnect");

        return Response.json(forked);
      }

      const boxMatch = /^\/api\/sandbox\/([^/]+)$/.exec(url.pathname);

      if (boxMatch && method === "GET") {
        const id = decodeURIComponent(boxMatch[1]!);
        const found = boxes.get(id);

        if (!found) return Response.json({ message: "not found" }, { status: 404 });

        if (id === "vm-fork-1" && found.state === "starting") {
          forkPendingPolls--;

          if (forkPendingPolls <= 0) found.state = "started";
        }

        return Response.json(found);
      }

      throw new Error(`Unexpected fixture request ${method} ${url.pathname}`);
    },
    { preconnect() {} },
  );

  const adapter = createDaytonaAdapter(fetcher);

  async function connect(onReference?: (ref: AdapterRecoveryReference) => void) {
    return Beachside.connect({
      adapter,
      config: {
        target: "us",
        environment: Image.prepared("prepared-vm"),
        network: "blocked",
      },
      credentials: { apiKey: "first-key" },
      onReference,
    });
  }

  return {
    source,
    boxes,
    calls,
    connect,
    forkBody: () => forkBody,
    setForkStatus(value: number) {
      forkStatus = value;
    },
    setForkDropAfterCreate(value: boolean) {
      forkDropAfterCreate = value;
    },
    setForkPendingPolls(value: number) {
      forkPendingPolls = value;
    },
  };
}

test("Daytona reports native Linux VM fork capabilities and forks a running VM", async () => {
  const f = fixture();
  const client = await f.connect();

  try {
    const caps = await client.capabilities();
    expect(caps.fork).toEqual({
      status: "supported",
      value: {
        preserve: "filesystem+memory",
        interruption: "pause",
        execution: "resume",
        independentLifecycle: true,
        options: {},
      },
    });

    const box = await client.sandboxes.create();
    const forked = await box.fork();

    expect(forked.id).toBe("vm-fork-1");
    expect(forked.reference).toBeDefined();
    expect(f.forkBody()?.name).toMatch(/^bs-fork-[0-9a-f]{24}$/);
    expect(f.calls.filter((c) => c === "POST /api/sandbox/vm-source-1/fork")).toHaveLength(1);

    // Reopen the forked sandbox from a fresh client using its saved reference.
    const second = await f.connect();

    try {
      const reopened = await second.sandboxes.get(forked.reference!);
      const info = await reopened.inspect();
      expect(reopened.id).toBe("vm-fork-1");
      expect(info.state).toBe("running");
    } finally {
      await second.close();
    }
  } finally {
    await client.close();
  }
});

test("Daytona fork waits for starting sandbox to reach started without replaying POST", async () => {
  const f = fixture();
  f.setForkPendingPolls(2);
  const client = await f.connect();

  try {
    const box = await client.sandboxes.create();
    const forked = await box.fork();

    expect(forked.id).toBe("vm-fork-1");
    expect(f.calls.filter((c) => c === "POST /api/sandbox/vm-source-1/fork")).toHaveLength(1);
    expect(f.calls.filter((c) => c === "GET /api/sandbox/vm-fork-1")).toHaveLength(2);
  } finally {
    await client.close();
  }
});

test("Daytona lost fork response recovers by deterministic fork name without replay", async () => {
  const f = fixture();
  f.setForkDropAfterCreate(true);
  const saved: AdapterRecoveryReference[] = [];

  const client = await f.connect((ref) => {
    if (ref.kind === "sandbox_fork") saved.push(structuredClone(ref));
  });

  try {
    const box = await client.sandboxes.create();
    const op = await box.submitFork();
    await expect(op.wait()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(f.calls.filter((c) => c === "POST /api/sandbox/vm-source-1/fork")).toHaveLength(1);
    expect(saved.length).toBeGreaterThan(0);

    // Recover from a fresh client using the saved checkpoint reference.
    const second = await f.connect();

    try {
      const recovered = await second.recover(saved[saved.length - 1]!);
      const forked = await recovered.wait();
      expect(forked).toMatchObject({ id: "vm-fork-1" });
      expect(f.calls.filter((c) => c === "POST /api/sandbox/vm-source-1/fork")).toHaveLength(1);
    } finally {
      await second.close();
    }
  } finally {
    await client.close();
  }
});

test("Daytona fork rejects ineligible sources and unsupported options before POST", async () => {
  const f = fixture();
  const client = await f.connect();

  try {
    const box = await client.sandboxes.create();

    // Unsupported fork options reject before any native call.
    await expect(box.fork({ labels: { a: "1" } })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(box.fork({ lifetimeSeconds: 600 })).rejects.toMatchObject({ code: "UNSUPPORTED" });

    // Container sandbox is unsupported for native fork.
    f.source.sandboxClass = "container";
    await expect(box.fork()).rejects.toMatchObject({ code: "UNSUPPORTED" });

    // Stopped Linux VM conflicts.
    f.source.sandboxClass = "linux-vm";
    f.source.state = "stopped";
    await expect(box.fork()).rejects.toMatchObject({ code: "CONFLICT" });

    // Mounted Linux VM is unsupported.
    f.source.state = "started";
    f.source.volumes = [{ volumeId: "vol-1", mountPath: "/data" }];
    await expect(box.fork()).rejects.toMatchObject({ code: "UNSUPPORTED" });

    // Unknown mounts are unsupported.
    f.source.volumes = undefined;
    await expect(box.fork()).rejects.toMatchObject({ code: "UNSUPPORTED" });

    expect(f.calls.filter((c) => c.endsWith("/fork"))).toHaveLength(0);
  } finally {
    await client.close();
  }
});

test("Daytona fork preserves definitive 422 rejection and treats 409 as unknown without replay", async () => {
  const f = fixture();
  f.setForkStatus(422);
  const client = await f.connect();

  try {
    const box = await client.sandboxes.create();
    await expect(box.fork()).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(f.calls.filter((c) => c === "POST /api/sandbox/vm-source-1/fork")).toHaveLength(1);

    f.setForkStatus(409);
    await expect(box.fork()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(f.calls.filter((c) => c === "POST /api/sandbox/vm-source-1/fork")).toHaveLength(2);
  } finally {
    await client.close();
  }
});
