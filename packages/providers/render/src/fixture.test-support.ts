import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Json } from "@beachside/adapter";
import { z } from "zod";

type StoredSandbox = {
  id: string;
  ownerId: string;
  sandboxGroupId: string;
  status:
    | "creating"
    | "running"
    | "suspending"
    | "suspended"
    | "resuming"
    | "errored"
    | "terminated";
  plan: string;
  networkPolicy: {
    type: "allow-all" | "deny-all" | "allow-list";
    rules?: { domain: string; protocol: "https" }[];
  };
  region: string;
  timeoutSeconds: number;
  idleTimeoutSeconds: number;
  createdAt: string;
  terminatedAt: string | null;
  env: Record<string, string>;
  exposedPorts: { protocol: "tcp"; port: number; url: string }[];
  rootDir: string;
  /** Number of GETs before transitioning creating -> running. */
  pendingCreates: number;
};

type StoredSnapshot = {
  id: string;
  sandboxGroupId: string;
  sourceSandboxId: string;
  kind: "filesystem" | "runtime";
  status: "creating" | "available" | "failed";
  plan: string;
  requestedAt: string;
  capturedAt: string | null;
  expiresAt: string;
  error: string | null;
  sourceDir: string;
};

type StoredImage = {
  id: string;
  sandboxGroupId: string;
  name: string;
  source: { repository: string; image: string; reference: string };
  sourceDigest: string;
  status: "pending" | "running" | "succeeded" | "failed";
  failureReason: string | null;
  createdAt: string;
  finishedAt: string | null;
};

type StoredGroup = {
  id: string;
  ownerId: string;
  name: string;
  region: string;
  isDefault: boolean;
  concurrencyLimit: number;
  createdAt: string;
};

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((accept, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => accept(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const ExecBodySchema = z.object({ command: z.string() });

const CreateBodySchema = z.object({
  ownerId: z.string(),
  sandboxGroupId: z.string().optional(),
  plan: z.string().optional(),
  networkPolicy: z
    .object({
      type: z.enum(["allow-all", "deny-all", "allow-list"]),
      rules: z.array(z.object({ domain: z.string(), protocol: z.literal("https") })).optional(),
    })
    .optional(),
  timeoutSeconds: z.number().optional(),
  idleTimeoutSeconds: z.number().optional(),
  env: z.record(z.string(), z.string()).optional(),
  exposedPorts: z.array(z.object({ protocol: z.literal("tcp"), port: z.number() })).optional(),
  snapshotId: z.string().optional(),
  buildId: z.string().optional(),
});

const SnapshotBodySchema = z.object({ kind: z.enum(["filesystem", "runtime"]).optional() });
const BuildBodySchema = z.object({ name: z.string(), sourceImage: z.string() });
const AddressSchema = z.object({ port: z.number() });

function serverPort(server: Server): number {
  const parsed = AddressSchema.safeParse(server.address());

  return parsed.success ? parsed.data.port : 0;
}

function sendJson(res: ServerResponse, status: number, body: Json) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function parseOci(source: string) {
  const [namePart = source, ref = "latest"] = source.includes("@")
    ? source.split("@")
    : source.split(":");

  const parts = namePart.split("/");
  const image = parts.pop() ?? namePart;
  const repository = parts.join("/") || "docker.io/library";

  return { repository, image, reference: ref };
}

export type RenderFixture = {
  readonly baseUrl: string;
  readonly primary: { apiKey: string; rotatedApiKey: string; workspaceId: string; groupId: string };
  readonly alternate: { apiKey: string; workspaceId: string; groupId: string };
  counters(): { create: number; destroy: number; release: number; httpCreates: number };
  loseNextCreateResponse(): void;
  holdNextCreateResponse(): void;
  releaseHeldCreateResponse(): void;
  failNextCreateWithServerError(): void;
  setCreateAsyncPolls(polls: number): void;
  setCorruptNextExecOutput(): void;
  setTamperNextCreateNetworkPolicy(): void;
  setTamperNextCreateAllowlist(): void;
  lastCreateNetworkPolicy(): StoredSandbox["networkPolicy"] | undefined;
  close(): Promise<void>;
};

export async function startRenderFixture(): Promise<RenderFixture> {
  const workDir = mkdtempSync(join(tmpdir(), "beachside-render-fixture-"));

  const primary = {
    apiKey: "rnd_fixture_primary_key_1",
    rotatedApiKey: "rnd_fixture_primary_key_2",
    workspaceId: "tea-primaryworkspace0001",
    groupId: "sbg-primarygroup000001",
  };

  const alternate = {
    apiKey: "rnd_fixture_alternate_key_1",
    workspaceId: "tea-alternateworkspace02",
    groupId: "sbg-alternategroup0002",
  };

  const validKeys = new Map<string, string>([
    [primary.apiKey, primary.workspaceId],
    [primary.rotatedApiKey, primary.workspaceId],
    [alternate.apiKey, alternate.workspaceId],
  ]);

  const groups = new Map<string, StoredGroup>([
    [
      primary.groupId,
      {
        id: primary.groupId,
        ownerId: primary.workspaceId,
        name: "Primary",
        region: "oregon",
        isDefault: true,
        concurrencyLimit: 10,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    [
      alternate.groupId,
      {
        id: alternate.groupId,
        ownerId: alternate.workspaceId,
        name: "Alternate",
        region: "frankfurt",
        isDefault: true,
        concurrencyLimit: 10,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  ]);

  const sandboxes = new Map<string, StoredSandbox>();
  const snapshots = new Map<string, StoredSnapshot>();
  const images = new Map<string, StoredImage>();

  let createCount = 0;
  let destroyCount = 0;
  let httpCreateCount = 0;
  let snapSeq = 0;
  let imgSeq = 0;
  let nextCreateFault: "none" | "lose" | "hold" | "server-error" = "none";
  let createAsyncPolls = 0;
  let corruptNextExec = false;
  let tamperNextNetworkPolicy: "none" | "allow-all" | "wrong-allowlist" = "none";
  let lastPostedNetworkPolicy: StoredSandbox["networkPolicy"] | undefined;
  let releaseHeld: (() => void) | undefined;

  function publicSandbox(sbx: StoredSandbox) {
    return {
      id: sbx.id,
      sandboxGroupId: sbx.sandboxGroupId,
      status: sbx.status,
      plan: sbx.plan,
      networkPolicy: sbx.networkPolicy,
      region: sbx.region,
      timeoutSeconds: sbx.timeoutSeconds,
      idleTimeoutSeconds: sbx.idleTimeoutSeconds,
      createdAt: sbx.createdAt,
      terminatedAt: sbx.terminatedAt,
      exposedPorts: sbx.exposedPorts,
    };
  }

  function mapGuestPath(sbx: StoredSandbox, guestPath: string): string {
    // Allow /tmp/... paths to resolve directly on local tmpfs so the exec wrapper's mktemp works,
    // while sandbox-relative or custom paths under /workspace map into sbx.rootDir.
    if (guestPath.startsWith("/tmp/")) return guestPath;
    const rel = guestPath.replace(/^\/+/, "");

    return resolve(sbx.rootDir, rel);
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const method = req.method ?? "GET";

    // Data plane routes (authorized by short-lived connect token).
    if (url.pathname.startsWith("/data/")) {
      const sbxId = url.pathname.split("/")[3] ?? "";
      const sbx = sandboxes.get(sbxId);

      if (!sbx) {
        sendJson(res, 404, { message: "Sandbox not found" });

        return;
      }

      if (url.pathname.startsWith("/data/exec/")) {
        if (sbx.status === "suspended") sbx.status = "running";
        const body = ExecBodySchema.parse(JSON.parse((await readBody(req)).toString("utf8")));

        if (corruptNextExec) {
          corruptNextExec = false;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `event: output\ndata: ${JSON.stringify({ stream: "stdout", data: "GARBAGE" })}\n\n`,
          );
          res.write(`event: exit\ndata: ${JSON.stringify({ exit_code: 0 })}\n\n`);
          res.end();

          return;
        }

        res.writeHead(200, { "Content-Type": "text/event-stream" });

        const child = spawn("/bin/bash", ["-c", body.command], {
          cwd: sbx.rootDir,
          env: { ...process.env, ...sbx.env },
          stdio: ["ignore", "pipe", "pipe"],
        });

        child.stdout.on("data", (chunk: Buffer) => {
          res.write(
            `event: output\ndata: ${JSON.stringify({ stream: "stdout", data: chunk.toString("utf8") })}\n\n`,
          );
        });
        child.stderr.on("data", (chunk: Buffer) => {
          res.write(
            `event: output\ndata: ${JSON.stringify({ stream: "stderr", data: chunk.toString("utf8") })}\n\n`,
          );
        });
        child.on("close", (code) => {
          res.write(`event: exit\ndata: ${JSON.stringify({ exit_code: code ?? 1 })}\n\n`);
          res.end();
        });
        req.on("close", () => {
          if (!child.killed) child.kill("SIGKILL");
        });

        return;
      }

      if (url.pathname.startsWith("/data/upload/")) {
        const targetPath = url.searchParams.get("path") ?? "";
        const localPath = mapGuestPath(sbx, targetPath);
        const data = await readBody(req);
        mkdirSync(dirname(localPath), { recursive: true });
        writeFileSync(localPath, data);
        res.writeHead(204);
        res.end();

        return;
      }

      if (url.pathname.startsWith("/data/download/")) {
        const targetPath = url.searchParams.get("path") ?? "";
        const localPath = mapGuestPath(sbx, targetPath);

        try {
          const data = readFileSync(localPath);
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": data.byteLength,
          });
          res.end(data);
        } catch {
          sendJson(res, 404, { message: "File not found" });
        }

        return;
      }
    }

    // Control plane auth check.
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const tokenWorkspace = validKeys.get(token);

    if (!tokenWorkspace) {
      sendJson(res, 401, { message: "Unauthorized" });

      return;
    }

    const path = url.pathname;

    // GET /v1/sandbox-groups/{id}
    let match = /^\/v1\/sandbox-groups\/([^/]+)$/.exec(path);

    if (match && method === "GET") {
      const group = groups.get(match[1]!);

      if (!group) {
        sendJson(res, 404, { message: "Sandbox group not found" });

        return;
      }

      sendJson(res, 200, group);

      return;
    }

    // GET /v1/sandbox-groups
    if (path === "/v1/sandbox-groups" && method === "GET") {
      const ownerId = url.searchParams.get("ownerId");

      const list = [...groups.values()].flatMap((sandboxGroup) =>
        (!ownerId || sandboxGroup.ownerId === ownerId) && sandboxGroup.ownerId === tokenWorkspace
          ? [{ sandboxGroup, cursor: sandboxGroup.id }]
          : [],
      );

      sendJson(res, 200, list);

      return;
    }

    // POST /v1/sandboxes
    if (path === "/v1/sandboxes" && method === "POST") {
      httpCreateCount += 1;

      const body = CreateBodySchema.parse(JSON.parse((await readBody(req)).toString("utf8")));

      if (nextCreateFault === "server-error") {
        nextCreateFault = "none";
        sendJson(res, 503, { message: "Service unavailable" });

        return;
      }

      if (body.ownerId !== tokenWorkspace) {
        sendJson(res, 403, { message: "Workspace mismatch" });

        return;
      }

      const groupId = body.sandboxGroupId ?? primary.groupId;
      const group = groups.get(groupId);

      if (!group || group.ownerId !== body.ownerId) {
        sendJson(res, 404, { message: "Sandbox group not found" });

        return;
      }

      createCount += 1;
      const id = `sbx-fixture${String(createCount).padStart(12, "0")}`;
      const rootDir = join(workDir, id);
      mkdirSync(rootDir, { recursive: true });

      if (body.snapshotId) {
        const snap = snapshots.get(body.snapshotId);

        if (!snap || snap.sandboxGroupId !== groupId) {
          sendJson(res, 404, { message: "Snapshot not found", code: "snapshot_not_found" });

          return;
        }
      }

      lastPostedNetworkPolicy = body.networkPolicy;

      let policy: StoredSandbox["networkPolicy"] = body.networkPolicy ?? { type: "allow-all" };

      if (tamperNextNetworkPolicy === "allow-all") policy = { type: "allow-all" };
      else if (tamperNextNetworkPolicy === "wrong-allowlist")
        policy = { type: "allow-list", rules: [{ domain: "evil.example", protocol: "https" }] };

      tamperNextNetworkPolicy = "none";

      const sbx: StoredSandbox = {
        id,
        ownerId: body.ownerId,
        sandboxGroupId: groupId,
        status: createAsyncPolls > 0 ? "creating" : "running",
        plan: body.plan ?? "1c-2g",
        networkPolicy: policy,
        region: group.region,
        timeoutSeconds: body.timeoutSeconds ?? 86400,
        idleTimeoutSeconds: body.idleTimeoutSeconds ?? 0,
        createdAt: new Date().toISOString(),
        terminatedAt: null,
        env: body.env ?? {},
        exposedPorts: (body.exposedPorts ?? []).map((p) => ({
          protocol: "tcp",
          port: p.port,
          url: `https://${id}-${p.port}.sandboxes.onrender.com`,
        })),
        rootDir,
        pendingCreates: createAsyncPolls,
      };

      sandboxes.set(id, sbx);

      if (nextCreateFault === "lose") {
        nextCreateFault = "none";
        req.socket.destroy();

        return;
      }

      if (nextCreateFault === "hold") {
        nextCreateFault = "none";
        await new Promise<void>((resolveHold) => {
          releaseHeld = resolveHold;
        });
      }

      sendJson(res, 201, publicSandbox(sbx));

      return;
    }

    // GET /v1/sandboxes
    if (path === "/v1/sandboxes" && method === "GET") {
      const groupId = url.searchParams.get("sandboxGroupId");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const cursor = url.searchParams.get("cursor");

      let rows = [...sandboxes.values()].filter(
        (s) => s.ownerId === tokenWorkspace && (!groupId || s.sandboxGroupId === groupId),
      );

      if (cursor) {
        const idx = rows.findIndex((s) => s.id === cursor);

        if (idx >= 0) rows = rows.slice(idx + 1);
      }

      const page = rows.slice(0, limit).map((s) => ({ sandbox: publicSandbox(s), cursor: s.id }));
      sendJson(res, 200, page);

      return;
    }

    // GET /v1/sandboxes/{id}
    match = /^\/v1\/sandboxes\/([^/]+)$/.exec(path);

    if (match && method === "GET") {
      const sbx = sandboxes.get(match[1]!);

      if (!sbx || sbx.ownerId !== tokenWorkspace) {
        sendJson(res, 404, { message: "Sandbox not found" });

        return;
      }

      if (sbx.status === "creating" && sbx.pendingCreates > 0) {
        sbx.pendingCreates -= 1;

        if (sbx.pendingCreates === 0) sbx.status = "running";
      }

      sendJson(res, 200, publicSandbox(sbx));

      return;
    }

    // POST /v1/sandboxes/{id}/terminate
    match = /^\/v1\/sandboxes\/([^/]+)\/terminate$/.exec(path);

    if (match && method === "POST") {
      const sbx = sandboxes.get(match[1]!);

      if (!sbx || sbx.ownerId !== tokenWorkspace) {
        sendJson(res, 404, { message: "Sandbox not found" });

        return;
      }

      if (sbx.status !== "terminated") {
        destroyCount += 1;
        sbx.status = "terminated";
        sbx.terminatedAt = new Date().toISOString();
      }

      res.writeHead(204);
      res.end();

      return;
    }

    // POST /v1/sandboxes/{id}/suspend
    match = /^\/v1\/sandboxes\/([^/]+)\/suspend$/.exec(path);

    if (match && method === "POST") {
      const sbx = sandboxes.get(match[1]!);

      if (!sbx || sbx.ownerId !== tokenWorkspace) {
        sendJson(res, 404, { message: "Sandbox not found" });

        return;
      }

      sbx.status = "suspended";
      res.writeHead(204);
      res.end();

      return;
    }

    // GET/PUT /v1/sandboxes/{id}/ports/{port}
    match = /^\/v1\/sandboxes\/([^/]+)\/ports\/(\d+)$/.exec(path);

    if (match && (method === "GET" || method === "PUT")) {
      const sbx = sandboxes.get(match[1]!);
      const port = Number(match[2]!);

      if (!sbx || sbx.ownerId !== tokenWorkspace) {
        sendJson(res, 404, { message: "Sandbox not found" });

        return;
      }

      let found = sbx.exposedPorts.find((p) => p.port === port);

      if (method === "PUT" && !found) {
        found = { protocol: "tcp", port, url: `https://${sbx.id}-${port}.sandboxes.onrender.com` };
        sbx.exposedPorts.push(found);
      }

      if (!found) {
        sendJson(res, 404, { message: "Port not exposed", code: "port_not_exposed" });

        return;
      }

      sendJson(res, 200, found);

      return;
    }

    // POST /v1/sandboxes/{id}/runs/{operation}/token
    match = /^\/v1\/sandboxes\/([^/]+)\/runs\/([^/]+)\/token$/.exec(path);

    if (match && method === "POST") {
      const sbx = sandboxes.get(match[1]!);

      if (!sbx || sbx.ownerId !== tokenWorkspace) {
        sendJson(res, 404, { message: "Sandbox not found" });

        return;
      }

      if (sbx.status === "terminated" || sbx.status === "errored") {
        sendJson(res, 409, { message: "Sandbox ended", code: "sandbox_not_running" });

        return;
      }

      const port = serverPort(server);
      sendJson(res, 200, {
        uri: `http://127.0.0.1:${port}/data/exec/${sbx.id}`,
        method: "POST",
        token: "connect-token-exec",
      });

      return;
    }

    // POST /v1/sandboxes/{id}/files/{operation}/token
    match = /^\/v1\/sandboxes\/([^/]+)\/files\/([^/]+)\/token$/.exec(path);

    if (match && method === "POST") {
      const sbx = sandboxes.get(match[1]!);
      const op = match[2]!;
      const filePath = url.searchParams.get("path") ?? "";

      if (!sbx || sbx.ownerId !== tokenWorkspace) {
        sendJson(res, 404, { message: "Sandbox not found" });

        return;
      }

      const port = serverPort(server);
      const encoded = encodeURIComponent(filePath);
      sendJson(res, 200, {
        uri: `http://127.0.0.1:${port}/data/${op}/${sbx.id}?path=${encoded}`,
        method: op === "upload" ? "PUT" : "GET",
        token: "connect-token-file",
      });

      return;
    }

    // POST /v1/sandboxes/{id}/snapshots
    match = /^\/v1\/sandboxes\/([^/]+)\/snapshots$/.exec(path);

    if (match && method === "POST") {
      const sbx = sandboxes.get(match[1]!);

      if (!sbx || sbx.ownerId !== tokenWorkspace) {
        sendJson(res, 404, { message: "Sandbox not found" });

        return;
      }

      const body = SnapshotBodySchema.parse(JSON.parse((await readBody(req)).toString("utf8")));

      snapSeq += 1;
      const id = `snp-fixture${String(snapSeq).padStart(12, "0")}`;
      const now = new Date().toISOString();

      const snap: StoredSnapshot = {
        id,
        sandboxGroupId: sbx.sandboxGroupId,
        sourceSandboxId: sbx.id,
        kind: body.kind ?? "runtime",
        status: "available",
        plan: sbx.plan,
        requestedAt: now,
        capturedAt: now,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        error: null,
        sourceDir: sbx.rootDir,
      };

      snapshots.set(id, snap);
      sendJson(res, 201, snap);

      return;
    }

    // GET/DELETE /v1/sandbox-groups/{groupId}/snapshots/{snapId}
    match = /^\/v1\/sandbox-groups\/([^/]+)\/snapshots\/([^/]+)$/.exec(path);

    if (match) {
      const [, groupId, snapId] = match;
      const snap = snapshots.get(snapId!);

      if (!snap || snap.sandboxGroupId !== groupId) {
        sendJson(res, 404, { message: "Snapshot not found", code: "snapshot_not_found" });

        return;
      }

      if (method === "GET") {
        sendJson(res, 200, snap);

        return;
      }

      if (method === "DELETE") {
        snapshots.delete(snapId!);
        res.writeHead(204);
        res.end();

        return;
      }
    }

    // GET /v1/sandbox-groups/{groupId}/snapshots
    match = /^\/v1\/sandbox-groups\/([^/]+)\/snapshots$/.exec(path);

    if (match && method === "GET") {
      const groupId = match[1]!;

      const list = [...snapshots.values()].flatMap((snapshot) =>
        snapshot.sandboxGroupId === groupId ? [{ snapshot, cursor: snapshot.id }] : [],
      );

      sendJson(res, 200, list);

      return;
    }

    // POST /v1/sandbox-groups/{groupId}/builds (images.import)
    match = /^\/v1\/sandbox-groups\/([^/]+)\/builds$/.exec(path);

    if (match && method === "POST") {
      const groupId = match[1]!;

      const body = BuildBodySchema.parse(JSON.parse((await readBody(req)).toString("utf8")));

      imgSeq += 1;
      const id = `sbb-fixture${String(imgSeq).padStart(12, "0")}`;
      const now = new Date().toISOString();

      const img: StoredImage = {
        id,
        sandboxGroupId: groupId,
        name: body.name,
        source: parseOci(body.sourceImage),
        sourceDigest: `sha256:${String(imgSeq).padStart(64, "0")}`,
        status: "succeeded",
        failureReason: null,
        createdAt: now,
        finishedAt: now,
      };

      images.set(id, img);
      sendJson(res, 201, img);

      return;
    }

    // GET /v1/sandbox-groups/{groupId}/builds
    match = /^\/v1\/sandbox-groups\/([^/]+)\/builds$/.exec(path);

    if (match && method === "GET") {
      const groupId = match[1]!;

      const list = [...images.values()].flatMap((build) =>
        build.sandboxGroupId === groupId ? [{ build, cursor: build.id }] : [],
      );

      sendJson(res, 200, list);

      return;
    }

    // GET/DELETE /v1/sandbox-groups/{groupId}/builds/{buildId}
    match = /^\/v1\/sandbox-groups\/([^/]+)\/builds\/([^/]+)$/.exec(path);

    if (match) {
      const [, groupId, buildId] = match;
      const img = images.get(buildId!);

      if (!img || img.sandboxGroupId !== groupId) {
        sendJson(res, 404, { message: "Image not found", code: "build_not_found" });

        return;
      }

      if (method === "GET") {
        sendJson(res, 200, img);

        return;
      }

      if (method === "DELETE") {
        images.delete(buildId!);
        res.writeHead(204);
        res.end();

        return;
      }
    }

    sendJson(res, 404, { message: `Unhandled fixture route: ${method} ${path}` });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = serverPort(server);

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    primary,
    alternate,
    counters: () => ({
      create: createCount,
      destroy: destroyCount,
      release: 0,
      httpCreates: httpCreateCount,
    }),
    loseNextCreateResponse() {
      nextCreateFault = "lose";
    },
    holdNextCreateResponse() {
      nextCreateFault = "hold";
    },
    releaseHeldCreateResponse() {
      releaseHeld?.();
      releaseHeld = undefined;
    },
    failNextCreateWithServerError() {
      nextCreateFault = "server-error";
    },
    setCreateAsyncPolls(polls: number) {
      createAsyncPolls = polls;
    },
    setCorruptNextExecOutput() {
      corruptNextExec = true;
    },
    setTamperNextCreateNetworkPolicy() {
      tamperNextNetworkPolicy = "allow-all";
    },
    setTamperNextCreateAllowlist() {
      tamperNextNetworkPolicy = "wrong-allowlist";
    },
    lastCreateNetworkPolicy() {
      return lastPostedNetworkPolicy;
    },
    async close() {
      releaseHeld?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}
