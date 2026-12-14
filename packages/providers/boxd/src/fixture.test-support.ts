import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { z } from "zod";
import { EventEmitter } from "node:events";
import {
  Client,
  Server,
  ServerCredentials,
  credentials,
  status,
  type MethodDefinition,
  type UntypedServiceImplementation,
  type ServerDuplexStream,
  type ServerWritableStream,
  type ServerUnaryCall,
  type sendUnaryData,
} from "@grpc/grpc-js";
import {
  AccountNamespace,
  Disks,
  MachineTokens,
  Machines,
  Orgs,
  Regions,
  Secrets,
  Snapshots,
} from "@boxd-sh/sdk";
import { createNativeClient, type CallContext } from "./transport";

type Transport = ConstructorParameters<typeof Machines>[0];

const Request = z.object({
  vmId: z.string().default(""),
  sourceVmId: z.string().default(""),
  vm: z.string().default(""),
  snapshot: z.string().default(""),
  version: z.number().default(0),
  machines: z.array(z.string()).default([]),
  expiresInSecs: z.number().default(0),
  timeoutSecs: z.number().default(0),
  enabled: z.boolean().default(false),
  mode: z.string().default(""),
  diskId: z.string().default(""),
  name: z.string().default(""),
  path: z.string().default(""),
  imageRef: z.string().default(""),
  isolated: z.boolean().default(false),
  deleteAfterSecs: z.number().default(0),
  sizeBytes: z.number().default(0),
  data: z.instanceof(Uint8Array).default(() => new Uint8Array()),
  labels: z.record(z.string(), z.string()).default({}),
  entries: z.array(z.string()).default([]),
  spec: z
    .object({
      isolated: z.boolean().default(false),
      labels: z.record(z.string(), z.string()).default({}),
      egress: z.array(z.string()).default([]),
      secrets: z.array(z.string()).optional(),
      size: z.string().optional(),
    })
    .optional(),
  // Secret set/list/remove requests.
  kind: z.string().default(""),
  value: z.string().default(""),
  scope: z.string().default(""),
  domains: z.array(z.string()).default([]),
  config: z
    .object({
      vcpu: z.number().default(0),
      srf: z.object({ autoSuspendTimeoutSecs: z.number().optional() }).optional(),
      network: z
        .object({
          proxies: z
            .array(
              z.object({
                name: z.string(),
                port: z.number(),
                auth: z.string().default(""),
              }),
            )
            .default([]),
        })
        .optional(),
      volumes: z
        .array(z.object({ diskId: z.string(), mountPath: z.string(), readOnly: z.boolean() }))
        .default([]),
    })
    .optional(),
});

type MachineRecord = {
  vmId: string;
  name: string;
  status: string;
  imageRef: string;
  vcpu: number;
  memoryBytes: number;
  billingOrgId: string;
  billingOrg: string;
  isolated: boolean;
  deleteAtMs: number;
  botProtection: boolean;
  botProtectionMode?: string;
  autoSuspendTimeoutSecs?: number;
  autoHibernateTimeoutSecs?: number;
  idleIgnoreOutbound?: boolean;
  proxies: { name: string; port: number; auth?: string }[];
  egressAllow: string[];
  labels: Record<string, string>;
  sourceInfo?: { kind: string; name: string; version: number | null; id: string };
  /** Epoch seconds; boxd reports 0 for machines without a recorded creation time. */
  createdAt?: number;
  sshPort?: number;
  sshDisabled?: boolean;
  spec?: { version: number; secrets: string[]; isolated: boolean; labels: Record<string, string> };
};

/** A stored secret; the fixture keeps the value so tests can check what was stored. */
type VarRecord = { name: string; scope: string; value: string; domains: string[] };

type SnapshotRecord = {
  snapshotId: string;
  name: string;
  /** Latest ready version; 0 before the first capture lands. */
  version: number;
  status: string;
  capturing: number;
  pendingReads: number;
  billingOrgId: string;
  vcpu: number;
  memoryBytes: number;
  sizeBytes: number;
  createdAt: number;
  updatedAt: number;
  useCount: number;
  /** The source's labels at save time, which a restore inherits. */
  labels: Record<string, string>;
};

type DiskRecord = {
  diskId: string;
  name: string;
  status: string;
  sizeBytes: number;
  attachments: { vmId: string; mountPath: string; mountMode: string }[];
};

// oxlint-disable-next-line anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters -- Test wire codecs accept untrusted protobuf values; public native codecs perform serialization/decoding.
type Codec = { path: string; request(bytes: Buffer): unknown; response(value: unknown): Buffer };

/** Test-only: obtain method codecs through the same public constructors as production. */
async function methods() {
  const codecs = new Map<string, Codec>();

  const capture: Transport = {
    supportsInteractiveExec: false,
    async consoleOrigin() {
      return "https://app.boxd.sh";
    },
    close() {},
    async unary(method) {
      codecs.set(method.name, {
        path: `/boxd.api.v1.BoxdApi/${method.name}`,
        request: (bytes) => method.requestType.decode(bytes),
        response: (value) =>
          Buffer.from(method.responseType.encode(method.responseType.fromJSON(value)).finish()),
      });

      return method.responseType.fromJSON({});
    },
    serverStream(method) {
      codecs.set(method.name, {
        path: `/boxd.api.v1.BoxdApi/${method.name}`,
        request: (bytes) => method.requestType.decode(bytes),
        response: (value) =>
          Buffer.from(method.responseType.encode(method.responseType.fromJSON(value)).finish()),
      });
      const events = new EventEmitter();
      queueMicrotask(() => events.emit("end"));

      return {
        on(event, listener) {
          events.on(event, listener);
        },
      };
    },
    duplex(method) {
      codecs.set(method.name, {
        path: `/boxd.api.v1.BoxdApi/${method.name}`,
        request: (bytes) => method.requestType.decode(bytes),
        response: (value) =>
          Buffer.from(method.responseType.encode(method.responseType.fromJSON(value)).finish()),
      });
      const events = new EventEmitter();

      return {
        on(event, listener) {
          events.on(event, listener);
        },
        write() {},
        end() {
          queueMicrotask(() => events.emit("end"));
        },
        cancel() {},
      };
    },
    clientStream() {
      throw Error("Unexpected streaming upload");
    },
  };

  const machines = new Machines(capture),
    disks = new Disks(capture),
    account = new AccountNamespace(capture),
    orgs = new Orgs(capture),
    regions = new Regions(capture),
    snapshots = new Snapshots(capture),
    secrets = new Secrets(capture),
    machineTokens = new MachineTokens(capture);

  await Promise.allSettled([
    account.get(),
    account.config(),
    account.linkSshKey({ pubkey: "" }),
    orgs.list(),
    regions.list(),
    machines.setEgressAllow("id", []),
    machines.create({ image: "ubuntu:24.04" }),
    machines.create({ fromSnapshot: "snapshot" }),
    machines.fork("id"),
    secrets.set("NAME", "value"),
    secrets.list(),
    secrets.delete("NAME"),
    snapshots.create("id", "snapshot"),
    snapshots.get("snapshot"),
    snapshots.list(),
    snapshots.delete("snapshot"),
    machines.get("id"),
    machines.list(),
    machines.delete("id"),
    machines.pause("id"),
    machines.setBotProtection("id", false),
    machines.setAutoSuspendTimeout("id", 0),
    machines.setAutoHibernateTimeout("id", 0),
    machines.setIdleIgnoreOutbound("id", false),
    machines.proxies.list("id"),
    machineTokens.create({ machines: ["id"] }),
    machines.wake("id"),
    machines.setDeleteAfter("id", 900),
    disks.create("disk", 1024 ** 3),
    disks.list(),
    disks.delete("id"),
    machines.files.upload("id", "/file", new Uint8Array()),
    machines.files.download("id", "/file"),
    machines.files.listDir("id", "/"),
    machines.files.mkdir("id", "/dir"),
    machines.files.delete("id", "/dir"),
    machines.exec("id", { command: ["true"], encoding: "buffer" }),
  ]);

  return codecs;
}

export async function boxdFixture() {
  const effects = { create: 0, destroy: 0, release: 0 };
  const calls: Array<{ method: string; request: unknown; regional?: boolean }> = [];
  const machines = new Map<string, MachineRecord>();
  const disks = new Map<string, DiskRecord>();
  const snapshots = new Map<string, SnapshotRecord>();
  const vars = new Map<string, VarRecord>();
  let snapshotPendingReads = 0;
  let snapshotFailure: "lose" | "fail" | undefined;
  let restoreLaterVersion = false;
  const files = new Map<string, Uint8Array>();
  const observedStates: string[] = [];

  let loseCreate = false,
    holdCreate = false;

  let releaseHeld: (() => void) | undefined;

  let failExpiry = false,
    uploadCount: number | undefined,
    badOrg = false,
    truncatedListing = false;

  let execFrames: { data: Uint8Array; exitCode: number; isStderr?: boolean }[] = [
    { data: Uint8Array.of(0, 255, 128), exitCode: 0 },
  ];

  let omitExit = false;
  let holdExec = false;
  let releaseExec: (() => void) | undefined;
  let execCancelled = 0;
  /** Like boxd's default image: commands can leave processes that outlive them. */
  let systemd = false;
  let terminated = 0;
  let localFilesystem = false;
  let lostHelper = "";
  let execFailures = 0;
  let machineStates: string[] = [];
  let tokenResponse: Record<string, string | number | boolean | null> | undefined;
  let failNextGet = false;
  let failNextExpiry = false;
  let rejectCreate: { code: number; message: string } | undefined;
  let wrongGetId = false;
  let failLifecycleRead = false;
  let downloadChunks: Uint8Array[] | undefined;
  let egressFailure: "lose" | "reject" | undefined;
  /** An older boxd ignores create-time timers and answers without the machine. */
  let ignoreTimers = false;
  const restoreSpecs: unknown[] = [];
  const timer = (seconds: number) => (seconds && !ignoreTimers ? Date.now() + seconds * 1000 : 0);

  const answered = (id: string) => {
    const machine = machines.get(id);

    return machine && !ignoreTimers ? { ...machine } : undefined;
  };

  let defaultEgress: string[] = [];

  let sshHostKey =
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl boxd-proxy";

  const linkedKeys: string[] = [];
  const dialed: string[] = [];
  const definition: Record<string, MethodDefinition<unknown, unknown>> = {};
  const implementation: UntypedServiceImplementation = {};

  for (const [name, codec] of await methods()) {
    const stream = name === "Exec" || name === "DownloadFileStream";
    definition[name] = {
      path: codec.path,
      requestStream: name === "Exec",
      responseStream: stream,
      requestSerialize: (value) => Buffer.from(JSON.stringify(value)),
      requestDeserialize: codec.request,
      responseSerialize: codec.response,
      responseDeserialize: (bytes) => bytes,
    };

    if (name === "Exec") {
      implementation[name] = (call: ServerDuplexStream<unknown, object>) => {
        let command = "";
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Capture decoded native frames for assertions without interpreting command contents.
        call.on("data", (request: unknown) => {
          command += JSON.stringify(request);
          calls.push({ method: name, request });
        });
        call.on("end", () => {
          // The adapter's own control commands answer apart from the scripted user command.
          const controlExit = command.includes("/proc/1/comm")
            ? Number(!systemd)
            : command.includes("[ ! -s ")
              ? 0
              : command.includes("kill -s TERM")
                ? (terminated++, releaseExec?.(), 0)
                : undefined;

          if (controlExit !== undefined) {
            call.write({ data: new Uint8Array(), exitCode: controlExit });
            call.end();

            return;
          }

          if (execFailures > 0) {
            execFailures--;
            call.emit("error", { code: status.UNAVAILABLE, details: "guest agent unavailable" });

            return;
          }

          for (const frame of execFrames) call.write(frame);

          const finish = () => {
            if (!omitExit)
              call.write({ data: new Uint8Array(), exitCode: execFrames.at(-1)?.exitCode ?? 0 });
            call.end();
          };

          if (!holdExec) {
            finish();

            return;
          }

          // A held command runs until released or until the client cancels the call.
          releaseExec = finish;
          call.on("cancelled", () => {
            execCancelled++;
            releaseExec = undefined;
          });
        });
      };
    } else if (name === "DownloadFileStream") {
      implementation[name] = (call: ServerWritableStream<unknown, object>) => {
        const request = Request.parse(call.request);
        calls.push({ method: name, request: call.request });

        // The local guest filesystem mode serves native transfers from the same disk as the helper.
        const local =
          localFilesystem && existsSync(request.path) ? readFileSync(request.path) : undefined;

        const chunks = downloadChunks ?? [local ?? files.get(request.path) ?? new Uint8Array()];
        const totalSize = chunks.reduce((sum, bytes) => sum + bytes.length, 0);

        for (const [index, data] of chunks.entries())
          call.write({ data, totalSize: index === 0 ? totalSize : 0 });
        call.end();
      };
    } else {
      implementation[name] = (
        call: ServerUnaryCall<unknown, object>,
        callback: sendUnaryData<object>,
      ) => {
        calls.push({
          method: name,
          request: call.request,
          regional: String(call.metadata.get("user-agent")[0] ?? "").includes("beachside-regional"),
        });
        const req = Request.parse(call.request);
        const key = String(call.metadata.get("authorization")[0] ?? "");
        const alternate = key.includes("alternate");
        // A member key fenced to a team org that is not the user's default org.
        const team = key.includes("team");
        const org = alternate ? "org-alternate" : team ? "org-team" : "org-main";
        const ok = (value = {}) => callback(null, value);
        const missing = () => callback({ code: status.NOT_FOUND, message: "absent" });

        switch (name) {
          case "Whoami":
            ok({ userId: "user-fixture" });
            break;
          case "GetConfig":
            ok({ defaultImage: "ubuntu:24.04", zone: "boxd.sh" });
            break;
          case "ListOrgs":
            ok(
              team
                ? {
                    orgs: [
                      { id: "org-personal", slug: "personal", name: "org-personal" },
                      { id: org, slug: "team", name: org },
                    ],
                    defaultOrgId: "org-personal",
                  }
                : {
                    orgs: [{ id: org, slug: alternate ? "alternate" : "main", name: org }],
                    defaultOrgId: org,
                  },
            );
            break;
          case "CreateVm": {
            if (rejectCreate) {
              callback(rejectCreate);
              rejectCreate = undefined;
              break;
            }

            // A spec create starts from the default image and carries size, labels and isolation.
            if (req.spec && (req.imageRef || req.isolated || req.config?.vcpu)) {
              callback({ code: status.INVALID_ARGUMENT, message: "put these in spec" });
              break;
            }

            effects.create++;
            const id = crypto.randomUUID();
            const vcpu = Number(req.spec?.size?.split("x")[0]) || req.config?.vcpu || 2;
            machines.set(id, {
              vmId: id,
              name: req.name,
              status: "running",
              imageRef: req.spec ? "ubuntu:24.04" : req.imageRef,
              // Unset vCPU takes the native default size class.
              vcpu,
              memoryBytes: vcpu * 4 * 1024 ** 3,
              billingOrgId: org,
              billingOrg: org,
              isolated: req.isolated || (req.spec?.isolated ?? false),
              deleteAtMs: timer(req.deleteAfterSecs),
              botProtection: true,
              autoSuspendTimeoutSecs: req.config?.srf?.autoSuspendTimeoutSecs ?? 0,
              autoHibernateTimeoutSecs: 14400,
              proxies: req.config?.network?.proxies ?? [],
              egressAllow: [...defaultEgress],
              labels: { ...req.labels, ...req.spec?.labels },
              createdAt: 1_800_000_000,
              sshPort: 10000 + machines.size,
              spec: req.spec && {
                version: 1,
                secrets: req.spec.secrets ?? [],
                isolated: req.spec.isolated,
                labels: req.spec.labels,
              },
            });

            for (const volume of req.config?.volumes ?? []) {
              const disk = disks.get(volume.diskId);

              if (disk)
                disk.attachments = [
                  {
                    vmId: id,
                    mountPath: volume.mountPath,
                    mountMode: volume.readOnly ? "ro" : "rw",
                  },
                ];
            }

            if (loseCreate) {
              loseCreate = false;
              callback({ code: status.UNAVAILABLE, message: "lost after effect" });
            } else if (holdCreate) {
              holdCreate = false;
              releaseHeld = () =>
                ok({
                  vmId: id,
                  name: req.name,
                  status: "running",
                  image: req.imageRef,
                  machine: answered(id),
                });
            } else
              ok({
                vmId: id,
                name: req.name,
                status: "running",
                image: req.imageRef,
                machine: answered(id),
              });
            break;
          }

          case "CreateSnapshot": {
            const machine = machines.get(req.vm);

            if (!machine) {
              missing();
              break;
            }

            if (machine.status !== "running") {
              callback({ code: status.FAILED_PRECONDITION, message: "machine is not running" });
              break;
            }

            const existing = [...snapshots.values()].find((value) => value.name === req.name);

            const record: SnapshotRecord = existing ?? {
              snapshotId: crypto.randomUUID(),
              name: req.name,
              version: 0,
              status: "pending",
              capturing: 0,
              pendingReads: 0,
              billingOrgId: machine.billingOrgId,
              vcpu: machine.vcpu,
              memoryBytes: machine.memoryBytes,
              sizeBytes: 5 * 1024 ** 3,
              createdAt: Date.now(),
              updatedAt: 0,
              useCount: 0,
              labels: {},
            };

            record.labels = { ...machine.labels };
            record.capturing = record.version + 1;
            record.status = snapshotFailure === "fail" ? "failed" : "pending";
            record.pendingReads = snapshotPendingReads;
            snapshots.set(record.snapshotId, record);

            if (snapshotFailure === "lose") {
              snapshotFailure = undefined;
              callback({ code: status.UNAVAILABLE, message: "lost after effect" });
              break;
            }

            snapshotFailure = undefined;
            ok({
              snapshotId: record.snapshotId,
              name: record.name,
              version: record.capturing,
              status: "pending",
            });
            break;
          }

          case "GetSnapshot": {
            const record = [...snapshots.values()].find(
              (value) =>
                (value.snapshotId === req.name || value.name === req.name) &&
                value.billingOrgId === org,
            );

            if (!record) {
              missing();
              break;
            }

            if (record.status === "pending" && record.pendingReads-- <= 0) {
              record.status = "ready";
              record.version = record.capturing;
              record.updatedAt = Date.now();
            }

            ok({ snapshot: record });
            break;
          }

          case "ListSnapshots":
            ok({
              snapshots: [...snapshots.values()].filter((value) => value.billingOrgId === org),
            });
            break;
          case "DeleteSnapshot": {
            const record = [...snapshots.values()].find(
              (value) => value.snapshotId === req.name || value.name === req.name,
            );

            if (!record) missing();
            else {
              snapshots.delete(record.snapshotId);
              ok();
            }

            break;
          }

          case "ForkVm": {
            const source = machines.get(req.sourceVmId);

            if (!source || source.billingOrgId !== org) {
              missing();
              break;
            }

            effects.create++;
            const id = crypto.randomUUID();
            machines.set(id, {
              ...structuredClone(source),
              vmId: id,
              name: req.name,
              status: "running",
              isolated: source.isolated || req.isolated,
              // A fork copies its source's timer unless the request sets one.
              deleteAtMs: req.deleteAfterSecs ? timer(req.deleteAfterSecs) : source.deleteAtMs,
              // A fork inherits the source's egress allowlist; labels merge over its labels.
              labels: { ...source.labels, ...req.labels },
              sourceInfo: { kind: "fork", name: source.name, version: null, id: source.vmId },
            });

            if (loseCreate) {
              loseCreate = false;
              callback({ code: status.UNAVAILABLE, message: "lost after effect" });
            } else
              ok({
                vmId: id,
                name: req.name,
                status: "running",
                forkedFrom: source.name,
                machine: answered(id),
              });
            break;
          }

          case "CreateVmFromSnapshot": {
            const record = [...snapshots.values()].find(
              (value) =>
                (value.snapshotId === req.snapshot || value.name === req.snapshot) &&
                value.billingOrgId === org,
            );

            if (!record) {
              missing();
              break;
            }

            if (record.version === 0) {
              callback({ code: status.FAILED_PRECONDITION, message: "snapshot is not ready" });
              break;
            }

            if (req.version > 0 && req.version !== record.version) {
              callback({ code: status.NOT_FOUND, message: "snapshot version not found" });
              break;
            }

            // boxd takes isolation and labels in the spec when a restore sends one.
            if (req.spec && (req.isolated || Object.keys(req.labels).length)) {
              callback({
                code: status.INVALID_ARGUMENT,
                message: "put labels and isolated in spec",
              });
              break;
            }

            // Decoding fills in proto defaults for secrets and size, which a restore never sends.
            if (req.spec) {
              const { secrets: _secrets, size: _size, ...restoreSpec } = req.spec;
              restoreSpecs.push(restoreSpec);
            } else restoreSpecs.push(null);
            effects.create++;
            record.useCount++;
            const id = crypto.randomUUID();
            machines.set(id, {
              vmId: id,
              name: req.name,
              status: "running",
              imageRef: "",
              vcpu: record.vcpu,
              memoryBytes: record.memoryBytes,
              billingOrgId: org,
              billingOrg: org,
              isolated: req.isolated || (req.spec?.isolated ?? false),
              deleteAtMs: timer(req.deleteAfterSecs),
              botProtection: true,
              proxies: req.config?.network?.proxies ?? [],
              // A restore starts with no allowlist unless its spec lists one; labels merge over the
              // captured ones.
              egressAllow: [...(req.spec?.egress ?? [])],
              labels: { ...record.labels, ...req.labels, ...req.spec?.labels },
              sourceInfo: {
                kind: "snapshot",
                name: record.name,
                // A name saved again between check and restore boots its newer version.
                version: record.version + (restoreLaterVersion ? 1 : 0),
                id: record.snapshotId,
              },
            });
            restoreLaterVersion = false;
            ok({ vmId: id, name: req.name, status: "running", machine: answered(id) });
            break;
          }

          case "ListRegions":
            ok({
              regions: [
                {
                  id: "fra",
                  name: "Frankfurt",
                  zone: "boxd.sh",
                  apiEndpoint: "https://boxd.sh:9443",
                  home: true,
                  orgState: "enabled",
                },
                {
                  id: "nyc",
                  name: "New York",
                  zone: "nyc.boxd.sh",
                  apiEndpoint: "https://nyc.boxd.sh:9443",
                  home: false,
                  orgState: "enabled",
                },
                {
                  id: "sgp",
                  name: "Singapore",
                  zone: "sgp.boxd.sh",
                  apiEndpoint: "https://sgp.boxd.sh:9443",
                  home: false,
                  orgState: "available",
                },
              ],
              orgId: org,
              thisRegion: "fra",
            });
            break;
          case "SetVmEgressAllow": {
            const machine = machines.get(req.vm);

            if (!machine) {
              missing();
              break;
            }

            if (egressFailure === "reject") {
              egressFailure = undefined;
              callback({ code: status.INVALID_ARGUMENT, message: "bad entry" });
              break;
            }

            machine.egressAllow = [...req.entries];

            if (egressFailure === "lose") {
              egressFailure = undefined;
              callback({ code: status.UNAVAILABLE, message: "lost after effect" });
            } else ok({ entries: req.entries });
            break;
          }

          case "GetVm": {
            if (failNextGet) {
              failNextGet = false;
              callback({ code: status.UNAVAILABLE, message: "lost metadata" });
              break;
            }

            const machine = machines.get(req.vmId);

            if (!machine) missing();
            else {
              machine.status = machineStates.shift() ?? machine.status;
              observedStates.push(machine.status);
              ok({
                ...machine,
                vmId: wrongGetId ? crypto.randomUUID() : machine.vmId,
                billingOrgId: badOrg ? "org-other" : machine.billingOrgId,
              });
            }

            break;
          }

          case "SetAutoSuspendTimeout":
          case "SetAutoHibernateTimeout":
          case "SetIdleIgnoreOutbound": {
            const machine = machines.get(req.vmId);

            if (!machine) missing();
            else {
              if (name === "SetAutoSuspendTimeout")
                machine.autoSuspendTimeoutSecs = req.timeoutSecs;
              else if (name === "SetAutoHibernateTimeout")
                machine.autoHibernateTimeoutSecs = req.timeoutSecs;
              else machine.idleIgnoreOutbound = req.enabled;
              ok();
            }

            break;
          }

          case "SetBotProtection": {
            const machine = machines.get(req.vmId);

            if (!machine) missing();
            else {
              machine.botProtection = req.enabled;
              machine.botProtectionMode = req.mode;
              ok();
            }

            break;
          }

          case "ListProxies": {
            const machine = machines.get(req.vm);

            if (!machine) missing();
            else
              ok({
                proxies: machine.proxies.map((proxy) => ({
                  name: proxy.name,
                  vmId: machine.vmId,
                  vmName: machine.name,
                  domain: `${proxy.name}.${machine.name}.boxd.sh`,
                  port: proxy.port,
                  effectivePort: proxy.port,
                  portMode: "locked",
                  auth: proxy.auth === "on",
                  authSetting: proxy.auth || "inherit",
                  authSource: proxy.auth ? "proxy" : "org",
                  authPreflight: false,
                })),
              });
            break;
          }

          case "CreateMachineToken": {
            const ids = req.machines.filter((id) => machines.has(id));

            if (!ids.length) missing();
            else {
              const ttl = req.expiresInSecs > 0 ? req.expiresInSecs : 3600;
              ok({
                token: `bxdm_${crypto.randomUUID().replaceAll("-", "")}`,
                expiresAt: Math.floor(Date.now() / 1000) + ttl,
                jti: crypto.randomUUID(),
                machineIds: ids,
              });
            }

            break;
          }

          case "ListVms":
            ok({
              vms: [...machines.values()].filter((machine) => machine.billingOrgId === org),
              sshHostKey,
            });
            break;
          case "LinkSshKey":
            linkedKeys.push(z.object({ pubkey: z.string() }).parse(call.request).pubkey);
            ok();
            break;
          case "SetDeleteAfter": {
            if (failExpiry || failNextExpiry) {
              failNextExpiry = false;
              callback({ code: status.UNAVAILABLE, message: "lost expiry" });
              break;
            }

            const machine = machines.get(req.vmId);

            if (!machine) {
              missing();
              break;
            }

            machine.deleteAtMs = Date.now() + req.deleteAfterSecs * 1000;
            ok({ deleteAtMs: machine.deleteAtMs });
            break;
          }

          case "SetVar":
            vars.set(`${req.scope}/${req.name}`, {
              name: req.name,
              scope: req.scope,
              value: req.value,
              domains: req.domains,
            });
            ok({ message: "set" });
            break;
          case "ListVars": {
            const bound = (name: string) =>
              [...machines.values()].filter((machine) => machine.spec?.secrets.includes(name))
                .length;

            ok({
              vars: [...vars.values()].map((item) => ({
                name: item.name,
                scope: item.scope,
                domains: item.domains,
                boundMachines: bound(item.name),
              })),
            });
            break;
          }

          case "RemoveVar":
            if (!vars.delete(`${req.scope}/${req.name}`)) missing();
            else ok({ message: "removed" });
            break;
          case "DestroyVm":
            effects.destroy++;
            machines.delete(req.vmId);

            for (const disk of disks.values())
              disk.attachments = disk.attachments.filter(
                (attachment) => attachment.vmId !== req.vmId,
              );
            ok();
            break;
          case "SuspendVm": {
            const machine = machines.get(req.vmId);

            if (!machine) missing();
            else {
              machine.status = "suspended";
              failNextGet = failLifecycleRead;
              ok();
            }

            break;
          }

          case "WakeVm": {
            const machine = machines.get(req.vmId);

            if (!machine) missing();
            else {
              machine.status = "running";
              failNextGet = failLifecycleRead;
              ok();
            }

            break;
          }

          case "CreateDisk": {
            const id = crypto.randomUUID();

            const disk = {
              diskId: id,
              name: req.name,
              status: "ready",
              sizeBytes: req.sizeBytes,
              attachments: [],
            };

            disks.set(id, disk);
            ok(disk);
            break;
          }

          case "ListDisks":
            ok({ disks: [...disks.values()] });
            break;
          case "DestroyDisk":
            disks.delete(req.diskId);
            ok();
            break;
          case "UploadFile":
            if (localFilesystem) writeFileSync(req.path, req.data);
            else files.set(req.path, req.data);
            ok({ bytesWritten: uploadCount ?? req.data.length });
            break;
          case "ListDir":
            ok({
              entries: [{ name: "file", sizeBytes: 3, permissions: "-rw-r--r--" }],
              truncated: truncatedListing,
            });
            break;
          default:
            ok();
        }
      };
    }
  }

  const server = new Server();
  server.addService(definition, implementation);

  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync("127.0.0.1:0", ServerCredentials.createInsecure(), (error, value) =>
      error ? reject(error) : resolve(value),
    ),
  );

  const factory = (apiKey: string) => {
    const native = createNativeClient(apiKey, {
      channel: new Client(`127.0.0.1:${port}`, credentials.createInsecure(), {
        "grpc.enable_retries": 0,
      }),
      // Regional calls reach the same server, marked so tests can tell where they went.
      connect: (target) => {
        dialed.push(target);

        return new Client(`127.0.0.1:${port}`, credentials.createInsecure(), {
          "grpc.enable_retries": 0,
          "grpc.primary_user_agent": "beachside-regional",
        });
      },
      exchange: async (_url, options) =>
        new Response(
          JSON.stringify(
            tokenResponse ?? {
              token: JSON.parse(String(options?.body)).api_key,
              expires_at: Date.now() / 1000 + 3600,
              user_id: "user-fixture",
              future_field: true,
            },
          ),
        ),
    });

    const localContext = new AsyncLocalStorage<CallContext>();
    const exec = native.machines.exec.bind(native.machines);
    // Test-only local guest execution complements the real protobuf transport
    // fixture. It avoids depending on Bun's loopback server for long workflows.
    // SAFETY: The adapter always requests buffer encoding for helper commands.
    native.machines.exec = (async (id, params) => {
      if (!localFilesystem || !Array.isArray(params.command) || params.command[0] !== "python3")
        return exec(id, params);
      calls.push({ method: "LocalHelper", request: { id, command: params.command } });
      const ctx = localContext.getStore();

      if (!ctx) throw Error("Missing local helper context");
      const command = params.command;

      return new Promise<import("@boxd-sh/sdk").ExecBytesResult>((resolve, reject) => {
        const child = execFile(
          command[0]!,
          command.slice(1),
          { encoding: "buffer", maxBuffer: 1048576, timeout: 5000, signal: ctx.signal },
          (error, stdout, stderr) => {
            if (error) {
              reject(error);

              return;
            }

            if (lostHelper === command[3]) {
              lostHelper = "";
              reject(Error("Lost local helper response after effect"));

              return;
            }

            ctx.confirmedExit = 0;
            resolve({ stdout, stderr, exitCode: 0, success: true });
          },
        );

        child.stdin?.end(ctx.stdin);
      });
    }) as typeof native.machines.exec;

    return {
      ...native,
      run<T>(ctx: CallContext, action: () => Promise<T>) {
        return localContext.run(ctx, () => native.run(ctx, action));
      },
      close() {
        effects.release++;
        native.close();
      },
    };
  };

  return {
    factory,
    loseLocalHelperResponse(op: string) {
      lostHelper = op;
    },
    localFilesystem() {
      localFilesystem = true;
    },
    calls,
    effects,
    machines,
    vars,
    disks,
    restoreSpecs,
    linkedKeys,
    sshHostKey(value: string) {
      sshHostKey = value;
    },
    ignoreCreateTimers() {
      ignoreTimers = true;
    },
    snapshots,
    snapshotPendingReads(value: number) {
      snapshotPendingReads = value;
    },
    loseNextSnapshotResponse() {
      snapshotFailure = "lose";
    },
    restoreNextFromLaterVersion() {
      restoreLaterVersion = true;
    },
    failNextSnapshot() {
      snapshotFailure = "fail";
    },
    /** Save the snapshot under its own name again, outside Beachside. */
    resaveSnapshot(id: string) {
      const record = snapshots.get(id);

      if (!record) throw Error("No snapshot");
      record.version++;
      record.capturing = record.version;
      record.updatedAt = Date.now();
    },
    files,
    dialed,
    observedStates,
    /** The allowlist boxd gives a new machine, as an org default could. */
    defaultEgress(value: string[]) {
      defaultEgress = [...value];
    },
    loseNextEgressResponse() {
      egressFailure = "lose";
    },
    rejectNextEgress() {
      egressFailure = "reject";
    },
    tokenResponse(value: Record<string, string | number | boolean | null>) {
      tokenResponse = { ...value };
    },
    machineStates(value: string[]) {
      machineStates = [...value];
    },
    execFailures(value: number) {
      execFailures = value;
    },
    loseNextCreateResponse() {
      loseCreate = true;
    },
    rejectNextCreate(code: number, message: string) {
      rejectCreate = { code, message };
    },
    holdNextCreateResponse() {
      holdCreate = true;
    },
    releaseHeldCreateResponse() {
      if (!releaseHeld) throw Error("No held create");
      releaseHeld();
    },
    failExpiry(value = true) {
      failExpiry = value;
    },
    failNextExpiry() {
      failNextExpiry = true;
    },
    uploadCount(value: number) {
      uploadCount = value;
    },
    badOrg(value = true) {
      badOrg = value;
    },
    truncateListing() {
      truncatedListing = true;
    },
    failNextGet() {
      failNextGet = true;
    },
    wrongGetId(value = true) {
      wrongGetId = value;
    },
    failLifecycleRead(value = true) {
      failLifecycleRead = value;
    },
    omitExit() {
      omitExit = true;
    },
    holdExec() {
      holdExec = true;
    },
    releaseExec() {
      if (!releaseExec) throw Error("No held exec");
      releaseExec();
      releaseExec = undefined;
    },
    /** Boot machines like the default image, whose processes can outlive their command. */
    systemd() {
      systemd = true;
    },
    get terminated() {
      return terminated;
    },
    get execCancelled() {
      return execCancelled;
    },
    execFrames(value: typeof execFrames) {
      execFrames = value;
    },
    downloadChunks(value: Uint8Array[]) {
      downloadChunks = value;
    },
    close() {
      server.forceShutdown();
    },
  };
}

/** How a user command reaches boxd: behind the prelude that sources the sandbox env file. */
export const userCommand = (line: string) =>
  `/bin/sh -c 'if [ -r "$HOME/.beachside.env" ]; then . "$HOME/.beachside.env"; fi; exec "$@"' beachside ${line}`;
