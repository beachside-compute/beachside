import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcessFixture } from "./processes.ts";
import { checkRecoveryTypes } from "./recovery-types.mjs";
import { z } from "zod";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));

const packages = [
  ["@beachside/adapter", "packages/adapter"],
  ["@beachside-internal/provider-spi", "packages/provider-spi"],
  ["@beachside-internal/provider-fake", "packages/providers/fake"],
  ["@beachside/daytona", "packages/providers/daytona"],
  ["@beachside/modal", "packages/providers/modal"],
  ["@beachside/boxd", "packages/providers/boxd"],
  ["@beachside/boat", "packages/providers/boat"],
  ["@beachside/runloop", "packages/providers/runloop"],
  ["@beachside/freestyle", "packages/providers/freestyle"],
  ["@beachside/archil", "packages/providers/archil"],
  ["@beachside/exe-dev", "packages/providers/exe-dev"],
  ["@beachside/upstash-box", "packages/providers/upstash-box"],
  ["@beachside/render", "packages/providers/render"],
  ["@beachside/vercel", "packages/providers/vercel"],
  ["@beachside/e2b", "packages/providers/e2b"],
  ["beachside", "packages/sdk"],
  ["@beachside/cli", "packages/cli"],
];

const forbidden = new Set([
  "@beachside-internal/store",
  "@beachside-internal/service-runtime",
  "hono",
  "drizzle-orm",
  "drizzle-kit",
  "mysql2",
  "better-sqlite3",
  "bun:sqlite",
]);

function run(command, args, cwd, env = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });

  if (result.error || result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed in ${cwd}:\n${result.error ?? ""}\n${result.stdout}\n${result.stderr}`,
    );

  return result.stdout.trim();
}

async function pack(directory) {
  const packageDirectory = resolve(root, directory);
  const manifest = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"));
  const before = new Set(await readdir(archives));
  run("bun", ["pm", "pack", "--destination", archives], packageDirectory);

  const added = (await readdir(archives)).filter(
    (file) => !before.has(file) && file.endsWith(".tgz"),
  );

  if (added.length !== 1)
    throw new Error(`Expected one archive for ${manifest.name}, got ${added.join(", ")}`);
  const archive = join(archives, added[0]);
  const contents = run("tar", ["-tzf", archive], root).split("\n");

  if (contents.some((path) => path.includes("/src/") || path.endsWith(".test.d.ts")))
    throw new Error(`${manifest.name} archive contains source or test declarations`);

  if (
    [
      "beachside",
      "@beachside/adapter",
      "@beachside/credential-client",
      "@beachside/daytona",
      "@beachside/e2b",
      "@beachside/boxd",
      "@beachside/boat",
      "@beachside/runloop",
      "@beachside/freestyle",
      "@beachside/archil",
      "@beachside/exe-dev",
      "@beachside/upstash-box",
      "@beachside/render",
      "@beachside/cli",
    ].includes(manifest.name)
  ) {
    for (const path of contents.filter((path) => /\.(?:js|d\.ts)$/.test(path))) {
      const source = run("tar", ["-xOzf", archive, path], root);

      if (/(?:from\s*|import\s*\(?)["']@beachside-internal\//.test(source))
        throw new Error(`${manifest.name} leaks private workspace in ${path}`);
    }
  }

  const packed = JSON.parse(run("tar", ["-xOzf", archive, "package/package.json"], root));

  const exports = z
    .record(z.string(), z.union([z.string(), z.record(z.string(), z.string())]))
    .parse(packed.exports ?? {});

  for (const value of Object.values(exports)) {
    const stringTarget = z.string().safeParse(value);
    const targets = stringTarget.success ? [stringTarget.data] : Object.values(value);

    if (targets.some((target) => !String(target).startsWith("./dist/")))
      throw new Error(`${manifest.name} has an export outside dist`);
  }

  return archive;
}

function inspectGraph(directory, initial) {
  const visited = new Set();

  function walk(name) {
    if (visited.has(name)) return;

    if (forbidden.has(name)) throw new Error(`Forbidden runtime dependency ${name}`);
    visited.add(name);
    const file = join(directory, "node_modules", ...name.split("/"), "package.json");
    const manifest = JSON.parse(run("cat", [file], directory));

    for (const dependency of Object.keys(manifest.dependencies ?? {})) walk(dependency);
  }

  for (const name of initial) walk(name);

  return [...visited];
}

async function consumer(directory, dependencies, overrides, source) {
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ private: true, type: "module", dependencies, overrides }, null, 2),
  );
  await writeFile(join(directory, "consumer.mjs"), source);
  run("bun", ["install", "--no-save"], directory);
}

async function checkTypes(directory, mode) {
  let source;

  if (mode === "credential-client")
    source = `
import { type BeachsideClient } from "beachside";
import { createCredentialBroker, githubActionsOidc, type BrokerGrant } from "@beachside/credential-client";

async function workflow(client: BeachsideClient) {
  const broker = createCredentialBroker({
    url: "https://broker.example.invalid",
    auth: githubActionsOidc({
      audience: "beachside-broker",
      env: { ACTIONS_ID_TOKEN_REQUEST_URL: "https://runner.example.invalid/token", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-token" },
    }),
  });
  const grant: BrokerGrant = await broker.issue({ integrations: ["github"], ttlSeconds: 120 });
  await broker.revoke(grant.id);

  return client.sandboxes.with({ credentials: broker.sandbox({ github: "github" }), network: "internet" }, (box) =>
    box.exec(["git", "clone", "https://github.com/acme/project.git"]),
  );
}
void workflow;
`;
  else if (mode === "observability")
    source = `
import { type TracerProvider } from "@opentelemetry/api";
import { Beachside, type ObservabilityOptions, diagnosticContext } from "beachside";
import { acme } from "@acme/beachside-adapter";
async function flow(provider: TracerProvider) {
  const options: ObservabilityOptions = { tracing: { tracerProvider: provider } };
  const client = await Beachside.connect({ adapter: acme, config: { region: "us" }, credentials: { token: "fixture" }, ...options });
  const safe = diagnosticContext(new Error("private"));
  await client.close();
  return safe.recoveryAvailable;
}
void flow;
`;
  else if (mode === "custom")
    source = `
import { Beachside, Image, type ReadOptions, type SandboxHandle, type ConnectOptions, type CloseOptions } from "beachside";
import { acme } from "@acme/beachside-adapter";
async function flow() {
  const setup: ConnectOptions = { signal: new AbortController().signal, timeoutMs: 30_000 };
  const cleanup: CloseOptions = { timeoutMs: 5_000 };
  const client = await Beachside.connect({ adapter: acme, config: { region: "us" }, credentials: { token: "fixture" }, ...setup });
  const box = await client.sandboxes.create({ environment: Image.prepared("image-1") });
  const handle: SandboxHandle = box;
  const options: ReadOptions = { signal: new AbortController().signal };
  const renewal: import("beachside").RenewResult = await handle.renew({ forSeconds: 61 }, options);
  const renewalOperation = await handle.submitRenew();
  const renewed = await renewalOperation.wait();
  const suspended: import("beachside").SuspendResult = await handle.suspend(options);
  const resumed: import("beachside").ResumeResult = await handle.resume(options);
  await (await handle.submitSuspend(options)).wait(options);
  await (await handle.submitResume(options)).wait(options);
  void suspended; void resumed;
  void renewal; void renewed;
  if (!box.reference) throw Error("Missing sandbox reference");
  const preparedRenewal = await client.operations.prepare("sandbox_renew", {
    sandbox: { id: box.id, reference: box.reference }, forSeconds: 61,
  });
  const resolvedRenewal: Readonly<import("beachside").RenewRequest> | undefined = preparedRenewal.renewal;
  void resolvedRenewal;
  await handle.inspect(options);
  await handle.inspect({ ...options, pollMs: 500 });
  await handle.readFile("/file", options);
  await handle.readFile("/file");
  const text: string = await handle.readTextFile("/file", options);
  await handle.readTextFile("/file");
  await handle.writeTextFile("/text", text);
  await handle.writeTextFile("/text", text, { overwrite: true, signal: options.signal });
  const entries: import("beachside").FileEntry[] = await handle.listFiles("/job", options);
  const exists: boolean = await handle.fileExists("/job/file", options);
  await handle.makeDirectory("/job/results", { recursive: true, signal: options.signal });
  await handle.removeFile("/job", { recursive: true, signal: options.signal });
  void entries; void exists;
  await box.destroy();
  await client.close(cleanup);
}
function lifecycleHooks(
  suspendSubmit: NonNullable<import("@beachside/adapter").AdapterSession["suspend"]>["submit"],
  resumeSubmit: NonNullable<import("@beachside/adapter").AdapterSession["resume"]>["submit"],
) {
  type Session = import("@beachside/adapter").AdapterSession;
  // @ts-expect-error Suspend must resolve an intent in prepare; callable hooks cannot do so.
  const callableSuspend: Session["suspend"] = suspendSubmit;
  // @ts-expect-error Resume must resolve an intent in prepare; callable hooks cannot do so.
  const callableResume: Session["resume"] = resumeSubmit;
  // @ts-expect-error Suspend requires prepare even when submit accepts a resolved input.
  const unresolvedSuspend: Session["suspend"] = { submit: suspendSubmit };
  // @ts-expect-error Resume requires prepare even when submit accepts a resolved input.
  const unresolvedResume: Session["resume"] = { submit: resumeSubmit };
  const suspend: Session["suspend"] = {
    async prepare(input) { return { ...input, intent: { action: "suspend", preserve: "filesystem" } }; },
    submit: suspendSubmit,
  };
  const resume: Session["resume"] = {
    async prepare(input) { return { ...input, intent: { action: "resume", forSeconds: 60 } }; },
    submit: resumeSubmit,
  };
  void callableSuspend; void callableResume; void unresolvedSuspend; void unresolvedResume;
  return { suspend, resume };
}
void lifecycleHooks;
// @ts-expect-error config must include region
void Beachside.connect({ adapter: acme, config: {}, credentials: { token: "fixture" } });
void flow;
`;
  else if (mode === "boxd")
    source = `
import { Beachside } from "beachside";
import { boxdAdapter } from "@beachside/boxd";
async function flow() {
  const client = await Beachside.connect({ adapter: boxdAdapter, config: { org: "team", networkPolicy: "internet" }, credentials: { apiKey: "fixture" } });
  const box = await client.sandboxes.create();
  const volume = await client.volumes.create({ name: "workspace" });
  const filesystem: "object-backed" | "block-backed" = (await volume.inspect()).filesystem;
  const suspended = await box.suspend();
  const connections: "dropped" | "preserved" = suspended.connections;
  await box.resume();
  await box.exec(["true"]);
  await box.writeFile("/file", new Uint8Array([0,255]), { overwrite: true });
  await box.readFile("/file");
  await box.destroy(); await volume.delete(); await client.close();
  return { filesystem, connections };
}
void flow;
`;
  else if (mode === "boat")
    source = `
import { Beachside, Image } from "beachside";
import { boatAdapter } from "@beachside/boat";
async function flow() {
  const client = await Beachside.connect({ adapter: boatAdapter, config: { network: "internet", machine: "small" }, credentials: { apiKey: "fixture" } });
  const box = await client.sandboxes.create({ environment: Image.prepared("ubuntu-24.04") });
  const suspended = await box.suspend();
  const preserve: "filesystem" | "filesystem+memory" = suspended.preserve;
  await box.resume();
  await box.exec(["true"]);
  await box.writeFile("/home/user/file", new Uint8Array([0,255]), { overwrite: true });
  await box.readFile("/home/user/file");
  await box.destroy(); await client.close();
  return { preserve };
}
void flow;
`;
  else if (mode === "runloop")
    source = `
import { Beachside, Image } from "beachside";
import { runloopAdapter } from "@beachside/runloop";
async function flow() {
  const client = await Beachside.connect({ adapter: runloopAdapter, config: { resources: { vcpus: 2 }, lifecycle: { idleSeconds: 600 } }, credentials: { apiKey: "fixture" } });
  const box = await client.sandboxes.create({ environment: Image.prepared("runloop-default"), networkPolicy: "blocked" });
  const { snapshot } = await box.snapshot();
  const restored = await snapshot.restore();
  const preview = await restored.preview(3000);
  const url: string = preview.url;
  await box.suspend(); await box.resume();
  await box.exec(["true"]);
  await box.writeFile("/home/user/file", new Uint8Array([0,255]), { overwrite: true });
  await box.readFile("/home/user/file");
  await snapshot.delete(); await restored.destroy(); await box.destroy(); await client.close();
  return { url };
}
void flow;
`;
  else if (mode === "freestyle")
    source = `
import { Beachside, Image } from "beachside";
import { freestyleAdapter } from "@beachside/freestyle";
async function flow() {
  const client = await Beachside.connect({ adapter: freestyleAdapter, config: { resources: { vcpus: 2 }, preview: { ports: [3000] } }, credentials: { apiKey: "fixture" } });
  const box = await client.sandboxes.create({ environment: Image.prepared("freestyle/ubuntu-sm"), networkPolicy: "blocked" });
  const preview = await box.preview(3000);
  const url: string = preview.url;
  const suspended = await box.suspend();
  const preserve: "filesystem" | "filesystem+memory" = suspended.preserve;
  await box.resume();
  await box.exec(["true"]);
  await box.writeFile("/root/file", new Uint8Array([0,255]), { overwrite: true });
  await box.readFile("/root/file");
  await box.destroy(); await client.close();
  return { url, preserve };
}
void flow;
`;
  else if (mode === "archil")
    source = `
import { Beachside, Preserve } from "beachside";
import { archilAdapter } from "@beachside/archil";
async function flow() {
  const client = await Beachside.connect({ adapter: archilAdapter, config: { region: "aws-us-east-1", resources: { vcpus: 2, memoryMiB: 4096 }, snapshots: { preserve: Preserve.FILESYSTEM } }, credentials: { apiKey: "fixture" } });
  const volume = await client.volumes.create({ name: "workspace" });
  const mounted = await client.sandboxes.create({ networkPolicy: "blocked", mounts: [volume.at("/workspace")] });
  await mounted.destroy({ storage: "allow-unconfirmed" });
  await volume.delete();
  // Archil forks only unmounted sandboxes, so the snapshot source has no mounts.
  const box = await client.sandboxes.create({ networkPolicy: "blocked" });
  const preview = await box.preview(3000);
  const url: string = preview.url;
  const { snapshot } = await box.snapshot();
  const restored = await snapshot.restore({ requireIndependentLifecycle: false });
  const suspended = await box.suspend();
  const preserve: "filesystem" | "filesystem+memory" = suspended.preserve;
  await box.resume();
  await box.exec(["true"]);
  await box.writeFile("/root/file", new Uint8Array([0,255]), { overwrite: true });
  await box.readFile("/root/file");
  await restored.destroy(); await snapshot.delete(); await box.destroy(); await client.close();
  return { url, preserve };
}
void flow;
`;
  else if (mode === "exe-dev")
    source = `
import { Beachside } from "beachside";
import { exeDevAdapter, exeDev } from "@beachside/exe-dev";
async function flow() {
  const client = await Beachside.connect({ adapter: exeDevAdapter, config: { network: "internet", resources: { vcpus: 2 }, placement: { pool: "build" }, preview: { access: "public" } }, credentials: { token: "exe1.fixture" } });
  const box = await client.sandboxes.create({ labels: { app: "smoke" } });
  const preview = await box.preview(8000);
  const url: string = preview.url;
  const fork = await box.fork();
  const suspended = await box.suspend();
  const preserve: "filesystem" | "filesystem+memory" = suspended.preserve;
  await box.resume();
  await box.exec(["true"]);
  await box.writeFile("/tmp/file", new Uint8Array([0,255]), { overwrite: true });
  await box.readFile("/tmp/file");
  await fork.destroy(); await box.destroy(); await client.close();
  return { url, preserve, bound: exeDev({ sshKey: "key", network: "internet" }) };
}
void flow;
`;
  else if (mode === "upstash-box")
    source = `
import { Beachside } from "beachside";
import { upstashBox, upstashBoxAdapter } from "@beachside/upstash-box";
async function flow() {
  const client = await Beachside.connect({
    adapter: upstashBoxAdapter,
    config: { network: { allow: ["example.com"] }, resources: { vcpus: 2 } },
    credentials: { apiKey: "fixture" },
  });
  const box = await client.sandboxes.create();
  await box.writeFile("/workspace/home/file", new Uint8Array([0, 255]));
  await box.readFile("/workspace/home/file");
  await box.destroy();
  await client.close();
  return upstashBox({ apiKey: "fixture" });
}
void flow;
`;
  else if (mode === "render")
    source = `
import { Beachside } from "beachside";
import { render, renderAdapter } from "@beachside/render";
async function flow() {
  const client = await Beachside.connect({
    adapter: renderAdapter,
    config: { workspaceId: "tea-fixture0000001", network: { allow: ["example.com"] }, resources: { vcpus: 2 } },
    credentials: { apiKey: "fixture" },
  });
  const box = await client.sandboxes.create();
  await box.writeFile("/tmp/file", new Uint8Array([0, 255]));
  await box.readFile("/tmp/file");
  await box.destroy();
  await client.close();
  return render({ apiKey: "fixture", workspaceId: "tea-fixture0000001" });
}
void flow;
`;
  else if (mode === "vercel")
    source = `
import { Beachside, Image } from "beachside";
import { vercelAdapter } from "@beachside/vercel";
async function flow() {
  const client = await Beachside.connect({ adapter: vercelAdapter, config: { teamId: "team", projectId: "project" }, credentials: { token: "fixture" } });
  const box = await client.sandboxes.create();
  const reopened = await client.sandboxes.get(box.reference!);
  void reopened;
  const result = await box.exec(["printf", "ready"]);
  const bytes: Uint8Array = result.stdout;
  await box.destroy();
  await client.close();
  return bytes;
}
void flow;
`;
  else if (mode === "modal")
    source = `
import { Beachside, Image } from "beachside";
import { modalAdapter } from "@beachside/modal";
async function flow() {
  const client = await Beachside.connect({ adapter: modalAdapter, config: { appName: "existing", environment: "main" }, credentials: { tokenId: "ak-fixture", tokenSecret: "as-fixture" } });
  const box = await client.sandboxes.create({ environment: Image.prepared("im-fixture"), networkPolicy: "blocked" });
  const bytes: Uint8Array = await box.readFile("/file");
  const exec = await box.exec({ command: { kind: "argv", argv: ["printf", "ready"] }, cwd: "/tmp", env: { KEY: "value" }, maxOutputBytes: 16 });
  await box.exec({ command: { kind: "argv", argv: ["cat"] }, stdin: "λ\\0💜" });
  await box.exec({ command: { kind: "argv", argv: ["cat"] }, stdin: Uint8Array.of(0, 255, 129) });
  const code: number | null = exec.exitCode;
  await box.writeFile("/file", new Uint8Array([0, 255]), { overwrite: false });
  const image = Image.oci("python:3.12-slim");
  await client.close();
  return { bytes, code, image };
}
void flow;
`;
  else if (mode === "daytona")
    source = `
import { Beachside, Image } from "beachside";
import { daytona } from "@beachside/daytona";
async function flow() {
  const client = await Beachside.connect(daytona({ target: "us", apiKey: "fixture", ttlMinutes: 15, networkPolicy: "blocked", environment: Image.prepared("snap-1") }));
  const built = await client.images.build({ source: Image.oci("alpine:3.21") });
  await client.sandboxes.create({ environment: Image.prepared(built.prepared), networkPolicy: "blocked" });
  await client.sandboxes.checkCreate();
  const box = await client.sandboxes.create();
  const tagged = await client.sandboxes.submitCreate({ labels: { job: "report" } });
  void tagged;
  const result = await box.exec({ command: { kind: "shell", script: "printf ready" } });
  const text = result.stdoutText();
  await client.close();
  return text;
}
void flow;
`;
  else if (mode === "e2b")
    source = `
import { Beachside, Image } from "beachside";
import { e2b, createE2BAdapter } from "@beachside/e2b";
async function flow() {
  const client = await Beachside.connect(e2b({ apiKey: "fixture", lifecycle: { lifetimeSeconds: 600 } }));
  const built = await client.images.build({ source: Image.oci("node:24") });
  const prepared = Image.prepared(built.prepared);
  const builtBox = await client.sandboxes.create({ environment: prepared, networkPolicy: "blocked" });
  await builtBox.destroy();
  await client.sandboxes.checkCreate();
  const box = await client.sandboxes.create();
  const tagged = await client.sandboxes.submitCreate({ labels: { job: "report" } });
  void tagged;
  const output = await box.exec({ command: { kind: "argv", argv: ["printf", "test"] } });
  const bytes: Uint8Array = await box.readFile("/tmp/file");
  await box.writeFile("/tmp/file", bytes, { overwrite: false });
  await client.close();
  return output;
}
void e2b({ apiKey: "fixture", templateId: "template_1" });
async function configuredLifecycle() {
  const client = await Beachside.connect({
    adapter: createE2BAdapter(),
    config: { lifecycle: { lifetimeSeconds: 600, suspension: { preserve: "filesystem+memory" } }, preview: { access: "protected" } },
    credentials: { apiKey: "fixture" },
  });
  await client.close();
}
void configuredLifecycle;
void flow;
`;
  else if (mode === "builtins")
    source = `
import { Beachside } from "beachside";
import { daytona } from "@beachside/daytona";
import { e2b } from "@beachside/e2b";
async function flow() {
  const daytonaClient = await Beachside.connect(daytona({ apiKey: "fixture", target: "us", lifecycle: { lifetimeSeconds: 600 } }));
  const e2bClient = await Beachside.connect(e2b({ apiKey: "fixture", teamId: "team_1", templateId: "template_1" }));
  await daytonaClient.close();
  await e2bClient.close();
}
// @ts-expect-error Daytona requires an API key
void daytona({ target: "us" });
void e2b({ apiKey: "fixture", teamId: "team_1" });
void e2b({ apiKey: "fixture", networkPolicy: "internet" });
void flow;
`;
  else if (mode === "direct")
    source = `
import { Beachside, Image, type BeachsideClient, type SandboxHandle, type DirectBeachsideClient, type DirectSandboxHandle, type OutputPreview, type ExecOutput, type SandboxList, type SandboxListEntry, outputText } from "beachside";
import { createFakeAdapter } from "@beachside-internal/provider-fake/adapter";
async function flow() {
  const client: DirectBeachsideClient = await Beachside.connect({ adapter: createFakeAdapter({ url: "http://127.0.0.1:1234", token: "example-token-123456" }), config: {}, credentials: {} });
  const box: DirectSandboxHandle = await client.sandboxes.create({ environment: Image.prepared("fake-starter") });
  const scoped: number = await client.sandboxes.with({ environment: Image.prepared("fake-starter") }, async owned => {
    const handle: SandboxHandle = owned;
    return handle.id.length;
  }, { cleanupTimeoutMs: 1000, storage: "allow-unconfirmed" });
  void scoped;
  const commonClient: BeachsideClient = client;
  const commonSandbox: SandboxHandle = box;
  const destroy: SandboxHandle["destroy"] = box.destroy;
  void commonClient; void commonSandbox; void destroy;
  const listed: SandboxList = await client.sandboxes.list({ limit: 10 });
  const entry: SandboxListEntry | undefined = listed.items[0];
  if (entry?.reference) await client.sandboxes.get(entry.reference);
  const coverage: "provider-scope" | "managed" = listed.coverage;
  void coverage;
  const argv = ["fixture"] as const;
  const result = await box.exec(argv);
  const operation = await box.submitExec(argv);
  await operation.wait();
  const text: string = result.stdoutText();
  const oldNumeric: (maxBytes?: number) => string = result.stdoutText;
  const oldStderr: (maxBytes?: number) => string = result.stderrText;
  const oldOutputText: (bytes: Uint8Array, maxBytes?: number) => string = outputText;
  const preview: OutputPreview = result.stdoutPreview({ maxBytes: 4096 });
  const full: string = result.stdoutText({ full: true });
  const stderr: string = result.stderrText({ full: true });
  const standalone: string = outputText(result.stdout, { full: true });
  function acceptsOutput(output: ExecOutput) { return output.stdoutText(100); }
  void oldNumeric; void oldStderr; void oldOutputText; void preview; void full; void stderr; void standalone; void acceptsOutput;
  // @ts-expect-error full mode cannot mix in a display bound
  result.stdoutText({ full: true, maxBytes: 1 });
  // @ts-expect-error preview options cannot select full mode
  result.stderrPreview({ full: true });
  const volume=await client.volumes.create({name:"consumer-state"});
  const mounted=await client.sandboxes.create({environment:Image.prepared("base"),mounts:[volume.at("/mnt/data")]});
  const captured=await box.snapshot();
  const snapshot=await client.snapshots.get(captured.snapshot.reference);
  const restored=await snapshot.restore({mounts:[volume.at("/mnt/data")]});
  void snapshot.restore();
  void snapshot.submitRestore();
  // @ts-expect-error legacy maps are absent from new public types
  void snapshot.restore({networkPolicy:"blocked", mounts:{}});
  if(!restored.reference)throw Error("Restored sandbox reference missing");
  const reopenedBox=await client.sandboxes.get(JSON.parse(JSON.stringify(restored.reference)));
  if(reopenedBox.id!==restored.id||(await reopenedBox.inspect()).state!=="running")throw Error("Restored sandbox reopen failed");
  await restored.destroy();
  await mounted.destroy({storage:"allow-unconfirmed"});
  await snapshot.delete();await volume.delete();
  await client.close();
  return text;
}
void flow;
`;
  else throw new Error(`Unknown typecheck mode: ${mode}`);

  await writeFile(join(directory, "types.ts"), source);
  await writeFile(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        types: [],
      },
      include: ["types.ts"],
    }),
  );
  run(join(root, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], directory);
}

const directSource = `
import { OutcomeUnknownError as RootUnknown } from "beachside";
import { Beachside, Image, outputText } from "beachside";
import { createFakeAdapter } from "@beachside-internal/provider-fake/adapter";
if (RootUnknown.name !== "OutcomeUnknownError") throw new Error("SDK error export unavailable");
const client = await Beachside.connect({ adapter: createFakeAdapter({ url: process.env.FAKE_URL, token: process.env.FAKE_TOKEN }), config: {}, credentials: {} });
try {
  const box = await client.sandboxes.create({ environment: Image.prepared("fake-starter") });
  let owned;
  const scoped = await client.sandboxes.with({ environment: Image.prepared("fake-starter") }, async scopeBox => {
    owned = scopeBox;
    return scopeBox.id;
  });
  if (!owned || scoped !== owned.id) throw new Error("Scoped callback value missing");
  if ((await owned.inspect()).state !== "destroyed") throw new Error("Scoped compute cleanup missing");
  const listed = await client.sandboxes.list();
  const live = listed.items.find((item) => item.id === box.id);
  if (!live?.reference || (await client.sandboxes.get(live.reference)).id !== box.id) throw new Error("Listed sandbox did not reopen");
  const command = { kind: "argv", argv: ["fixture", "packed"] };
  const result = await box.exec(command.argv);
  if (result.exitCode !== 0 || result.stdout.length !== 4 || result.stdout[0] !== 255 || result.stdout[1] !== 0) throw new Error("Binary execution output changed");
  if (result.stdoutText(1) !== "�…" || result.stderrText(0) !== "") throw new Error("Numeric text helpers changed");
  if (outputText(result.stdout, { full: true }) !== result.stdoutText({ full: true })) throw new Error("Full helpers disagree");
  const report = await box.exec(["fixture", "json"]);
  const preview = report.stdoutPreview({ maxBytes: 4096 });
  if (!preview.shortened || preview.text !== report.stdoutText(4096)) throw new Error("Preview metadata changed");
  if (report.truncated) throw new Error("Captured report may be incomplete");
  const parsed = JSON.parse(report.stdoutText());
  if (report.stdoutText() !== report.stdoutText({ full: true }) || outputText(report.stdout) !== report.stdoutText()) throw new Error("Default helpers shortened captured bytes");
  if (parsed.payload.length !== 20_000 || report.stderrPreview().shortened || report.stderrText({ full: true }) !== "diagnostic") throw new Error("Full JSON or independent stderr failed");
  const bytes = Uint8Array.from([0, 255, 129]);
  await box.writeFile("/data/packed", bytes);
  const loaded = await box.readFile("/data/packed");
  if (loaded.length !== bytes.length || loaded.some((value, index) => value !== bytes[index])) throw new Error("Binary file changed");
  const text = "Ada 🌊 café\\r\\n終";
  await box.writeTextFile("/data/text", text);
  if (await box.readTextFile("/data/text") !== text) throw new Error("Text roundtrip changed");
  const encoded = await box.readFile("/data/text");
  if (encoded.length !== new TextEncoder().encode(text).length) throw new Error("Text byte encoding changed");
  await box.writeTextFile("/data/text", "", { overwrite: true });
  if (await box.readTextFile("/data/text", { signal: new AbortController().signal }) !== "") throw new Error("Empty text changed");
  await box.destroy();
  process.stdout.write("packed direct flow passed\\n");
} finally { await client.close(); }
`;

const daytonaSource = `
import { Beachside, Image } from "beachside";
import { createDaytonaAdapter } from "@beachside/daytona";
let nativeState = "started";
let name = "", mutations = 0, receiptCleanups = 0, snapshotName = "", labels = {}, renewalWindows = [], blockAll = true;
const files = new Map([["/file", Uint8Array.from([0,255])]]);
const origin = "https://proxy.app.daytona.io/toolbox";
const native = (state = nativeState) => ({ sandboxClass: "container", volumes: [], autoDeleteInterval: -1, labels, id: "native-1", name, organizationId: "org-1", target: "us", state, networkBlockAll: blockAll, public: false, toolboxProxyUrl: origin });
const mock = async (input, init = {}) => {
  const url = new URL(String(input));
  const json = value => Response.json(value);
  if (url.pathname === "/api/api-keys/current") return json({ organizationId: "org-1" });
  if (url.pathname === "/api/organizations/org-1") return json({ id: "org-1", sandboxLimitedNetworkEgress: false });
  if (url.pathname === "/api/regions") return json([{ id: "us", name: "United States", regionType: "shared", organizationId: "org-1" }]);
  if (url.pathname === "/api/snapshots/snap-1") return json({ id: "snap-1", organizationId: "org-1", state: "active", regionIds: ["us"], sandboxClass: "linux-vm" });
  if (url.pathname === "/api/snapshots" && init.method === "POST") {
    mutations++; snapshotName = JSON.parse(init.body).name;
    return json({ id: "built-1", name: snapshotName, imageName: "alpine:3.21", organizationId: "org-1", state: "active", regionIds: ["us"], sandboxClass: "container" });
  }
  if (url.pathname.startsWith("/api/snapshots/")) return snapshotName && [snapshotName, "built-1"].includes(decodeURIComponent(url.pathname.split("/").at(-1)))
    ? json({ id: "built-1", name: snapshotName, imageName: "alpine:3.21", organizationId: "org-1", state: "active", regionIds: ["us"], sandboxClass: "container" }) : new Response(null, { status: 404 });
  if (url.pathname === "/api/sandbox" && init.method === "POST") { nativeState = "started"; mutations++; const body = JSON.parse(init.body); name = body.name; labels = body.labels; blockAll = body.networkBlockAll === true; return json(native()); }
  if (["/api/sandbox/native-1/stop", "/api/sandbox/native-1/start"].includes(url.pathname)) { mutations++; nativeState = url.pathname.endsWith("/stop") ? "stopped" : "started"; return new Response(null, {status: 204}); }
  if (url.pathname.startsWith("/api/sandbox/native-1/ttl/")) { mutations++; renewalWindows.push(Number(url.pathname.split("/").at(-1))*60); return json(native()); }
  if (url.pathname === "/api/sandbox/native-1" && init.method === "DELETE") { mutations++; return json(native("destroyed")); }
  if (url.pathname === "/api/sandbox/native-1") return json(native());
  if (url.pathname.endsWith("/process/execute")) {
    const command = JSON.parse(init.body).command;
    // Dropping a delivered receipt is cleanup, not a replayed mutation.
    if (/^rm -rf -- '\\/tmp\\/\\.beachside-(?:exec|write)-[0-9a-f]{64}'$/.test(command)) { receiptCleanups++; return json({ exitCode: 0, result: "" }); }
    mutations++;
    if ((command.startsWith("mkdir -m 700 -- ") && !command.includes("BEACHSIDE-EXEC-V1"))) return json({ exitCode: 0, result: "" });
    if (command.startsWith("cat ")) {
      const match = /^cat '([^']+)' > '([^']+)'/.exec(command);
      if (!match) throw Error("Invalid packed Daytona write command");
      files.set(match[2], files.get(match[1]));
      files.delete(match[1]);
      return json({ exitCode: 0, result: "" });
    }
    return json({ exitCode: 0, result: "BEACHSIDE-EXEC-V1\\n0\\n2\\n1\\n 00 ff\\nBEACHSIDE-STDERR\\n 7f\\nBEACHSIDE-END\\n" });
  }
  if (url.pathname.endsWith("/files/upload-v2")) {
    mutations++;
    const path = url.searchParams.get("path");
    files.set(path, new Uint8Array(await init.body.get("file").arrayBuffer()));
    return json({ name: "file", path, type: "file" });
  }
  if (url.pathname.endsWith("/files/download")) {
    const bytes = files.get(url.searchParams.get("path"));
    return bytes ? new Response(bytes) : new Response(null, { status: 404 });
  }
  throw new Error("Unexpected fixture request: " + url.pathname);
};
const client = await Beachside.connect({ adapter: createDaytonaAdapter(mock), config: { target: "us", networkPolicy: "blocked" }, credentials: { apiKey: "fixture-only" } });
try {
  const built = await client.images.build({ source: Image.oci("alpine:3.21") });
  if (built.prepared.value !== "built-1" || built.prepared.provider !== "daytona" || built.retainedResources[0]?.ownership !== "unknown" || mutations !== 1) throw Error("Daytona scoped build mismatch");
  const box = await client.sandboxes.create({ environment: Image.prepared(built.prepared), networkPolicy: "blocked" });
  if (!box.reference) throw Error("Missing packed sandbox reference");
  const fresh = await Beachside.connect({ adapter: createDaytonaAdapter(mock), config: { target: "us", networkPolicy: "blocked" }, credentials: { apiKey: "rotated-fixture" } });
  try {
    const reopened = await fresh.sandboxes.get(JSON.parse(JSON.stringify(box.reference)));
    if ((await reopened.inspect()).state !== "running" || reopened.id !== box.id) throw Error("Packed sandbox reopening differs");
    const saved = JSON.parse(JSON.stringify(reopened.reference));
    const suspend = await reopened.submitSuspend();
    if ((await suspend.wait()).preserve !== "filesystem") throw Error("Packed Daytona preservation differs");
    const inactive = await fresh.sandboxes.get(saved);
    if ((await inactive.inspect()).state !== "stopped") throw Error("Packed inactive reopen woke sandbox");
    if ((await inactive.resume()).execution !== "fresh" || inactive.id !== box.id) throw Error("Packed Daytona resume differs");
    const recoveredSuspend = await fresh.recover(JSON.parse(JSON.stringify(suspend.reference)));
    if (recoveredSuspend.kind !== "sandbox_suspend" || (await recoveredSuspend.wait()).observation.state !== "stopped") throw Error("Packed suspend recovery differs");
    const renewal = await reopened.submitRenew({forSeconds:61});
    if((await renewal.wait()).requested.forSeconds!==120)throw Error("Packed Daytona rounding differs");
    const recovered=await fresh.recover(JSON.parse(JSON.stringify(renewal.reference)));
    if(recovered.kind!=="sandbox_renew"||(await recovered.wait()).requested.forSeconds!==120||renewalWindows.join()!=="120")throw Error("Packed Daytona renewal replay");
  } finally { await fresh.close(); }
  const result = await box.exec({ command: { kind: "shell", script: "printf test" } });
  if (result.stdout[0] !== 0 || result.stdout[1] !== 255 || result.stderr[0] !== 127) throw new Error("Binary output mismatch");
  await box.writeFile("/file", Uint8Array.from([0,255]), { overwrite: true });
  const stopped = new AbortController();
  stopped.abort();
  try { await box.readFile("/file", { signal: stopped.signal }); throw Error("Pre-aborted read succeeded"); }
  catch (error) { if (error.code !== "WAIT_ABORTED" || error.effect !== "none") throw error; }
  const bytes = await box.readFile("/file", { signal: new AbortController().signal });
  if (bytes[0] !== 0 || bytes[1] !== 255) throw new Error("Binary file mismatch");
  await box.destroy();
  // Ten mutations plus the exec (and its receipt) a fresh resume spends reading recorded setup state.
  if (mutations !== 11) throw new Error("Mutation replay in packed consumer: " + mutations);
  if (receiptCleanups !== 3) throw new Error("Packed Daytona receipts not dropped: " + receiptCleanups);
  if (process.env.PACKED_LIFECYCLE_EXAMPLE) {
    const { saveWorkspace, finishWorkspace, daytonaSetup } = await import("./lifecycle-example.mjs");
  globalThis.fetch = mock;
  let savedExample;
  const savedResult = await saveWorkspace(daytonaSetup("fixture"), "built-1", async ref => { savedExample=JSON.parse(JSON.stringify(ref)); });
  const finished = await finishWorkspace(daytonaSetup("rotated-fixture"), savedExample);
  if(savedResult.observation.state!=="stopped" || finished.inactive.state!=="stopped" || finished.resumed.reference.nativeId!==savedExample.nativeId || new TextDecoder().decode(finished.bytes)!=="saved") throw Error("Packed public lifecycle example differs");
  }
  process.stdout.write("packed Daytona fixture flow passed\\n");
} finally { await client.close(); }
`;

const vercelSource = `
import assert from "node:assert/strict";
import { Beachside, Image } from "beachside";
import { createVercelAdapter, vercelAdapter } from "@beachside/vercel";
assert.equal(vercelAdapter.name, "vercel");
let stopped = false, closed = 0, mutations = 0;
const session = () => ({ id: "session_1", region: "iad1", vcpus: 2, timeout: 900000, startedAt: 1700000000000, status: stopped ? "stopped" : "running", networkPolicy: { mode: "deny-all" } });
const adapter = createVercelAdapter(() => ({
 close() { closed++; },
 async fetch(input, init) {
  const url = new URL(input);
  assert.equal(url.origin, "https://vercel.com");
  assert.equal(url.searchParams.get("teamId"), "team");
  if (init.method === "POST") mutations++;
  let value;
  if (url.pathname === "/api/v2/teams/team") value = { id: "team" };
  else if (url.pathname === "/api/v2/projects/project") value = { id: "project", accountId: "team" };
  else if (url.pathname === "/api/v2/sandboxes") value = { sandboxes: [], pagination: { next: null } };
  else if (url.pathname === "/api/v3/sandboxes") {
   const body = JSON.parse(init.body);
   assert.equal(body.persistent, false);
   assert.equal(body.image, "vercel/sandbox/universal:latest");
   value = { session: session(), routes: [], sandbox: { image: "vercel/sandbox/universal@sha256:" + "a".repeat(64), mounts: {}, name: body.name, currentSessionId: "session_1", persistent: false, status: "running", networkPolicy: { mode: "deny-all" } } };
  } else if (url.pathname === "/api/v2/sandboxes/sessions/session_1/stop") { stopped = true; value = {}; }
  else if (url.pathname === "/api/v2/sandboxes/sessions/session_1") value = { session: session() };
  else throw new Error("Unexpected route " + url.pathname);
  return Response.json(value);
 }
}));
const client = await Beachside.connect({ adapter, config: { teamId: "team", projectId: "project", network: "blocked" }, credentials: { token: "fixture" } });
const box = await client.sandboxes.create({ networkPolicy: "vercel-deny-all" });
assert.equal(box.id, "session_1");
await box.destroy();
await client.close();
assert.equal(stopped, true);
assert.equal(closed, 1);
assert.equal(mutations, 2);
console.log("Packed Vercel adapter passed");
`;

const modalSource = `
import { Beachside, Image } from "beachside";
import { createModalAdapter } from "@beachside/modal";
let creates = 0, terminates = 0, closed = 0;
const records = new Map();
const files = new Map();
const executions = new Map();
const execCommands = new Map();
let writePath = "";
const transport = {
  async lookupApp(name, environment) { if (name !== "existing" || environment !== "main") throw Error("Wrong App"); return "ap-fixture"; },
  async imageExists(id) { return id === "im-fixture"; },
  async create(input) {
    if (input.appId !== "ap-fixture" || (input.imageId !== "im-fixture" && input.ociReference !== "python:3.12-slim") || input.timeoutMs !== 300000 || input.regions?.[0] !== "us-east-1") throw Error("Wrong create input");
    creates++;
    records.set(input.name, { id: "sb-" + creates, tags: input.tags, running: true });
    return "sb-" + creates;
  },
  async findBySubmission(appId, name) { if (appId !== "ap-fixture") throw Error("Wrong correlation scope"); return records.get(name) ?? null; },
  async *list(appId) { if (appId !== "ap-fixture") throw Error("Wrong inventory scope"); for (const record of records.values()) if (record.running) yield record; },
  async readBytes(id, path, maxBytes) { if (!id.startsWith("sb-") || maxBytes !== 1048576) throw Error("Wrong read"); return files.get(path) ?? Uint8Array.from([0, 255, 128]); },
  async fileExists(_id, path) { return files.has(path); },
  async start(input) {
    execCommands.set(input.execId, input.command);
    if (input.command[0] === "/bin/sh" && input.command[2]?.includes("cat >")) {
      writePath = input.command.at(-1);
      executions.set(input.execId, { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array(), truncated: false });
    } else if (input.command.join(" ") === "printf ready") {
      if (input.cwd !== "/tmp" || input.env?.KEY !== "value") throw Error("Wrong exec input");
      executions.set(input.execId, { exitCode: 0, stdout: Uint8Array.from([0, 255]), stderr: new Uint8Array(), truncated: false });
    } else if (input.command.join(" ") === "cat") {
      executions.set(input.execId, { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array(), truncated: false });
    } else {
      throw Error("Wrong exec input");
    }
  },
  async stdin(_id, execId, bytes) {
    const command = execCommands.get(execId);
    if (command?.[0] === "/bin/sh" && command[2]?.includes("cat >")) {
      files.set(writePath, bytes.slice());
      executions.set(execId, { exitCode: 0, stdout: new TextEncoder().encode(String(bytes.length) + "\\n"), stderr: new Uint8Array(), truncated: false });
    } else if (command?.length === 1 && command[0] === "cat") {
      executions.set(execId, {
        exitCode: 0,
        stdout: Uint8Array.from([...bytes, ...new TextEncoder().encode("out")]),
        stderr: new TextEncoder().encode("err"),
        truncated: false,
      });
    }
  },
  async result(_id, execId) { return executions.get(execId); },
  async terminate() { terminates++; for (const record of records.values()) record.running = false; return true; },
  async poll() { return "stopped"; },
  close() { closed++; },
};
const client = await Beachside.connect({ adapter: createModalAdapter(() => transport), config: { appName: "existing", environment: "main", region: "us-east-1", timeoutSeconds: 300 }, credentials: { tokenId: "ak-fixture", tokenSecret: "as-fixture" } });
try {
  const box = await client.sandboxes.create({ environment: Image.prepared("im-fixture"), networkPolicy: "blocked", region: "us-east-1" });
  const bytes = await box.readFile("/file");
  if (bytes.length !== 3 || bytes[0] !== 0 || bytes[1] !== 255 || bytes[2] !== 128) throw Error("Binary read mismatch");
  const result = await box.exec({ command: { kind: "argv", argv: ["printf", "ready"] }, cwd: "/tmp", env: { KEY: "value" }, maxOutputBytes: 16 });
  if (result.exitCode !== 0 || result.stdout[0] !== 0 || result.stdout[1] !== 255) throw Error("Binary exec mismatch");
  const textInput = "λ\\0💜";
  const textBytes = new TextEncoder().encode(textInput);
  const textResult = await box.exec({ command: { kind: "argv", argv: ["cat"] }, stdin: textInput, maxOutputBytes: 32 });
  if (textResult.exitCode !== 0 || textResult.stdout.length !== textBytes.length + 3 || textBytes.some((byte, index) => textResult.stdout[index] !== byte) || new TextDecoder().decode(textResult.stdout.slice(textBytes.length)) !== "out" || new TextDecoder().decode(textResult.stderr) !== "err") throw Error("Finite UTF-8 stdin changed");
  const binaryInput = Uint8Array.of(0, 255, 129);
  const binaryResult = await box.exec({ command: { kind: "argv", argv: ["cat"] }, stdin: binaryInput, maxOutputBytes: 32 });
  if (binaryResult.exitCode !== 0 || binaryInput.some((byte, index) => binaryResult.stdout[index] !== byte) || new TextDecoder().decode(binaryResult.stdout.slice(binaryInput.length)) !== "out") throw Error("Finite binary stdin changed");
  await box.writeFile("/file", Uint8Array.from([0, 255, 129]), { overwrite: true });
  const roundtrip = await box.readFile("/file");
  if (roundtrip[2] !== 129) throw Error("Binary write mismatch");
  await box.destroy();
  const oci = await client.sandboxes.create({ environment: Image.oci("python:3.12-slim"), networkPolicy: "blocked", region: "us-east-1" });
  await oci.destroy();
  if (creates !== 2 || terminates !== 2) throw Error("Mutation replay in packed Modal consumer");
} finally { await client.close(); }
if (closed !== 1) throw Error("Owned provider was not released");
process.stdout.write("packed Modal fixture flow passed\\n");
`;

const e2bSource = `
import { Beachside, Image, OutcomeUnknownError } from "beachside";
import { createE2BAdapter } from "@beachside/e2b";
let creates = 0, kills = 0, closes = 0, buildName = "", retained = "", renewalWindows = [];
let record;
let failWrite = false;
const snapshots=new Map(),volumes=new Map();
const files = new Map();
const binary = Uint8Array.from([0, 255, 129]);
const transport = {
  state:{async template(id){return snapshots.has(id+":default")?{templateId:id,names:[],public:false,builds:[{buildId:"11111111-1111-4111-8111-111111111111",status:"ready"}]}:null;},async verifyAddress(){},async tags(){return [{tag:"default",buildId:"11111111-1111-4111-8111-111111111111"}];},async capture(){const value={snapshotId:"snapshot_packed:default",names:[]};snapshots.set(value.snapshotId,value);return value;},async snapshots(input){return {items:[...snapshots.values()].filter(value=>!input.name||value.snapshotId===input.name).slice(0,input.limit)};},async deleteSnapshot(id){return snapshots.delete(id+":default");},async createVolume(name){const value={volumeId:"volume_packed",name};volumes.set(value.volumeId,value);return value;},async volume(id){return volumes.get(id);},async volumes(){return [...volumes.values()];},async deleteVolume(id){return volumes.delete(id);}},
  async verifyAuth() {},
  async verifyTeam(id) { if (id !== "team_1") throw Error("Wrong team"); },
  async verifyTemplate(team, template) { if ((team !== undefined && team !== "team_1") || !["template_1", "template_oci"].includes(template)) throw Error("Wrong template"); return template; },
  async buildImage(reference, name) { if (reference !== "node:24") throw Error("Wrong OCI reference"); buildName = name; return { templateId: "template_oci", buildId: "build_1" }; },
  async findBuild(_team, name) { return name === buildName ? { templateId: "template_oci", buildId: "build_1", status: "ready" } : null; },
  async create(input) {
    if (!["base", "template_1", "template_oci", "snapshot_packed:11111111-1111-4111-8111-111111111111"].includes(input.templateId) || input.allowInternetAccess !== false) throw Error("Wrong native create");
    creates++;
    record = { id: "sb_" + creates, templateId: input.templateId === "base" ? "canonical_base" : input.templateId.split(":")[0], metadata: input.metadata, state: "running",allowPublicTraffic:input.allowPublicTraffic,lifecycle:{onTimeout:"kill",autoResume:false},envdVersion:"0.5.1",volumeMounts:Object.entries(input.volumeMounts??{}).map(([path,name])=>({path,name})) };
    return record.id;
  },
  async get(id) { return record?.id === id ? record : null; },
  async list(metadata) { return { items: record && Object.entries(metadata).every(([k,v]) => record.metadata[k] === v) ? [record] : [] }; },
  async suspend(id) { if(id!==record?.id)throw Error("Wrong suspend ID"); record.state = "paused"; },
  async resume(id, seconds) { if(id!==record?.id || seconds!==900)throw Error("Wrong resume intent"); record.state = "running"; },
  async renew(id, seconds) { if(id!==record?.id)throw Error("Wrong renewal ID"); renewalWindows.push(seconds); },
  async kill(id) { if (id !== record?.id) throw Error("Wrong kill"); retained = record.metadata.beachside_build ? record.templateId : ""; kills++; record = undefined; return true; },
  async run(_id, script) {
    if (script.includes("ln -T --")) { const staged = [...files.keys()].find((path) => path.includes(".beachside-write-")); if (!staged) throw Error("Missing staged file"); files.set("/tmp/no-clobber.bin", files.get(staged)); return "CREATED"; }
    if (script.includes(".status")) {
      const stdout = script.match(/\\/tmp\\/\\.beachside-[A-Za-z0-9_-]+\\.stdout/)?.[0];
      if (!stdout) throw Error("Missing command correlation path");
      files.set(stdout, binary);
      files.set(stdout.replace(".stdout", ".stderr"), Uint8Array.of(254));
      files.set(stdout.replace(".stdout", ".status"), new TextEncoder().encode("0"));
    }
    return "";
  },
  async read(_id, path, max) { const bytes = files.get(path); if (!bytes) throw Error("Missing binary file " + path); return { bytes: bytes.slice(0,max), truncated: bytes.length > max }; },
  async write(_id, path, bytes) {
    if (path === "/tmp/packed-failure.bin" && failWrite) throw Object.assign(Error("private native body"), {name: "SandboxError", statusCode: 500});
    files.set(path, bytes);
    if (path === "/tmp/packed-lost-ack.bin") throw Error("private lost response");
  },
  async remove(_id, path) { files.delete(path); },
  close() { closes++; },
};
const client = await Beachside.connect({ adapter: createE2BAdapter(() => transport), config: {}, credentials: { apiKey: "fixture" } });
try {
  const box = await client.sandboxes.create({ environment: Image.prepared("base"), networkPolicy: "blocked" });
  const result = await box.exec({ command: { kind: "argv", argv: ["printf", "test"] }, maxOutputBytes: 8 });
  if (result.stdout[0] !== 0 || result.stdout[1] !== 255 || result.stderr[0] !== 254) throw Error("Binary command output changed");
  await box.writeFile("/tmp/packed.bin", binary, { overwrite: true });
  await box.writeFile("/tmp/no-clobber.bin", binary, { overwrite: false });
  const renewal=await box.submitRenew({forSeconds:1});
  if((await renewal.wait()).requested.forSeconds!==60)throw Error("Packed E2B minimum differs");
  const recoveredRenewal=await client.recover(JSON.parse(JSON.stringify(renewal.reference)));
  if(recoveredRenewal.kind!=="sandbox_renew"||(await recoveredRenewal.wait()).requested.forSeconds!==60||renewalWindows.join()!=="60")throw Error("Packed E2B renewal replay");
  const suspended = await box.suspend();
  if(suspended.preserve!=="filesystem+memory")throw Error("Packed E2B preservation differs");
  const fresh = await Beachside.connect({adapter:createE2BAdapter(()=>transport),config:{},credentials:{apiKey:"fixture"}});
  try {
    const inactive = await fresh.sandboxes.get(JSON.parse(JSON.stringify(box.reference)));
    if((await inactive.inspect()).state!=="suspended")throw Error("Packed E2B inactive reopen woke sandbox");
    if((await inactive.resume()).execution!=="unknown" || inactive.id!==box.id)throw Error("Packed E2B execution evidence differs");
  } finally { await fresh.close(); }
  const loaded = await box.readFile("/tmp/packed.bin");
  if (loaded.some((byte, i) => byte !== binary[i])) throw Error("Binary file changed");
  await box.writeFile("/tmp/packed-failure.bin", binary, {overwrite: true});
  failWrite = true;
  let failed = false;
  try { await box.writeFile("/tmp/packed-failure.bin", Uint8Array.of(2,254,0), {overwrite: true}); }
  catch (error) {
    failed = error instanceof OutcomeUnknownError && error.message.includes("error=SandboxError, httpStatus=500") && !error.message.includes("private native body");
  }
  if (!failed) throw Error("Packed E2B native write failure classification lost");
  await box.writeFile("/tmp/packed-lost-ack.bin", binary, {overwrite: true});
  const capture=await box.snapshot();
  const saved=structuredClone(capture.snapshot.reference);
  await box.destroy();
  const snapshot=await client.snapshots.get(saved);
  const caps=await client.capabilities();
  if(caps.snapshots.restore.status!=="supported"||caps.mounts.status!=="unsupported")throw Error("Packed state capabilities differ");
  if(saved.nativeId!=="snapshot_packed"||saved.generation!=="11111111-1111-4111-8111-111111111111")throw Error("Captured build identity missing");
  const restored=await snapshot.restore({networkPolicy:"blocked"});
  if(!restored.reference)throw Error("Restored sandbox reference missing");
  const reopenedBox=await client.sandboxes.get(JSON.parse(JSON.stringify(restored.reference)));
  if(reopenedBox.id!==restored.id||(await reopenedBox.inspect()).state!=="running")throw Error("Restored sandbox reopen failed");
  if(record.metadata.beachside_snapshot!=="snapshot_packed:11111111-1111-4111-8111-111111111111")throw Error("Restore did not pin the captured UUID");
  await restored.destroy();
  await snapshot.delete();
  if(snapshots.size)throw Error("Containing snapshot cleanup failed");
  const volume=await client.volumes.create({name:"packed-data"});
  let mountRejected=false;try{await client.sandboxes.create({environment:Image.prepared("base"),mounts:[volume.at("/mnt/data")]});}catch(error){mountRejected=error.code==="UNSUPPORTED"&&error.effect==="none";}
  if(!mountRejected||!volumes.size)throw Error("Unsafe name-only mount dispatched");
  await volume.delete();if(volumes.size||snapshots.size)throw Error("Packed state artifact cleanup failed");
  const oci = await client.sandboxes.create({ environment: Image.oci("node:24"), networkPolicy: "blocked" });
  await oci.destroy();
  if (!buildName || retained !== "template_oci") throw Error("OCI retained template was hidden");
  const built = await client.images.build({ source: Image.oci("node:24") });
  if (built.prepared.value !== "template_oci" || built.prepared.provider !== "e2b" || built.retainedResources[0]?.ownership !== "unknown") throw Error("Scoped image build result mismatch");
  const fromBuild = await client.sandboxes.create({ environment: Image.prepared(built.prepared), networkPolicy: "blocked" });
  await fromBuild.destroy();
} finally { await client.close(); }
if (creates !== 4 || kills !== 4 || closes !== 2) throw Error("Packed E2B mutation or cleanup count mismatch");
process.stdout.write("packed E2B fixture flow passed\\n");
`;

const builtinsSource = `
import { daytona } from "@beachside/daytona";
import { e2b } from "@beachside/e2b";
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw Error("Factory construction performed provider I/O"); };
try {
  const daytonaAdapter = daytona({ apiKey: "fixture", target: "us", ttlMinutes: 15, networkPolicy: "blocked" });
  const e2bAdapter = e2b({ apiKey: "fixture" });
  if (daytonaAdapter.name !== "daytona" || e2bAdapter.name !== "e2b") throw Error("Official factory identity mismatch");
  if (!daytonaAdapter.bound || !e2bAdapter.bound) throw Error("Official factory did not bind public adapter contract");
  process.stdout.write("packed official adapter factories passed\\n");
} finally { globalThis.fetch = originalFetch; }
`;

const externalAdapterSource = `
import { z } from "zod";
import { defineAdapter, type SnapshotRestoreInput } from "@beachside/adapter";
export const metrics = { creates: 0, destroys: 0, closes: 0, observes: 0, builds: 0 };
export const acme = defineAdapter({
  name: "example.acme",
  config: z.strictObject({ region: z.string().min(1) }),
  credentials: z.strictObject({ token: z.string().min(1) }),
  async connect({ config, credentials, host }) {
    if (credentials.token !== "fixture") throw Error("Wrong fixture token");
    host.onClose(() => { metrics.closes++; });
    return {
      scope: { authority: { kind: "account", id: "fixture-account" }, partition: { region: config.region } },
      supports: { images: ["prepared"], network: ["blocked"] },
      async create(input, ctx) {
        if (!ctx.submissionId || input.image.value !== "image-1") throw Error("Wrong request");
        metrics.creates++;
        return { id: "box-1", state: "running" };
      },
      async destroy(box, _ctx) {
        if (box.id !== "box-1") throw Error("Wrong sandbox");
        metrics.destroys++;
        return { computeStopped: true, retainedResources: [] };
      },
    };
  },
});

export const restoreMetrics = { prepares: 0, submits: 0 };
export const storageAdapter = defineAdapter({
  name: "example.storage", config: z.strictObject({specs: z.boolean()}), credentials: z.strictObject({}),
  async connect({config}) {
    const scope = {authority: {kind: "account", id: "fixture"}, partition: {}};
    return {
      scope, supports: {images: ["prepared"], network: ["blocked"]},
      async create() { return {id: "unused", state: "running"}; },
      async destroy() { return {computeStopped: true, retainedResources: []}; },
      async snapshotInspect(reference) {
        return {reference, preserve: "filesystem", restoreExecution: "fresh", consistency: "unknown", source: null,
          state: "ready", createdAt: null, expiration: "unknown", excludedPaths: null, mounts: [], mountHandling: "none",
          restore: {networkPolicies: ["blocked"], resources: false, mounts: true, independentLifecycle: true},
          dependencies: [], nativeDependencies: null};
      },
      snapshotRestore: {
        mountInput: config.specs ? "specs" as const : undefined,
        async prepare(input: SnapshotRestoreInput) {
          restoreMetrics.prepares++;
          if (!config.specs && "mounts" in input.request) throw Error("Old hook received mounts");
          return input;
        },
        async submit(input: SnapshotRestoreInput) { restoreMetrics.submits++; return {id: "restored", state: "running", mounts: input.request.mounts}; },
      },
    };
  },
});

`;

const customSource = `
import { Beachside, Image, ResourceReference, assertResourceScope, AdapterSnapshot, AdapterVolume } from "beachside";
import { acme, metrics, storageAdapter, restoreMetrics } from "@acme/beachside-adapter";
const client = await Beachside.connect({
  adapter: acme,
  config: { region: "us" },
  credentials: { token: "fixture" },
});
try {
  const box = await client.sandboxes.create({ environment: Image.prepared("image-1") });
  const caps = await client.capabilities();
  if (caps.snapshots.capture.status !== "unsupported" || caps.volumes.status !== "unsupported") throw Error("Unimplemented state support was advertised");
  if ((await box.checkSnapshot({ requirements: { preserve: "filesystem" } })).status !== "unsupported") throw Error("Snapshot support mismatch");
  const required = { environment: Image.prepared("image-1"), requirements: { snapshot: { requirements: { preserve: "filesystem" } } } };
  if ((await client.sandboxes.checkCreate(required)).status !== "unsupported") throw Error("Required snapshot was accepted");
  try { await client.sandboxes.create(required); throw Error("Required snapshot allocated compute"); } catch (error) { if (error.code !== "UNSUPPORTED" || error.effect !== "none") throw error; }
  for (const kind of ["snapshot", "volume", "mount", "session"]) {
    const ref = ResourceReference.parse({ version: 1, kind, provider: "example.acme", scope: client.scope, nativeId: "native-1", generation: "g1", ownership: "unknown" });
    assertResourceScope(JSON.parse(JSON.stringify(ref)), { provider: "example.acme", scope: client.scope });
  }
  if (box.supports("exec")) throw Error("Unsupported operation was advertised");
  await box.destroy();
} finally { await client.close(); }
if (metrics.creates !== 1 || metrics.destroys !== 1 || metrics.closes !== 1) throw Error("Mutation or release count mismatch");
for (const specs of [false, true]) {
  const storage = await Beachside.connect({adapter: storageAdapter, config: {specs}, credentials: {}});
  try {
    const ref = {version: 1, kind: "snapshot", provider: "example.storage", scope: storage.scope, nativeId: "snap", ownership: "unknown"};
    const snapshot = new AdapterSnapshot(storage, ref);
    const volume = new AdapterVolume(storage, {...ref, kind: "volume", nativeId: "data"});
    for (const mounts of [undefined, [], {}]) await snapshot.restore({networkPolicy: "blocked", mounts});
    const before = {...restoreMetrics};
    if (specs) await snapshot.restore({networkPolicy: "blocked", mounts: [volume.at("/data")]});
    else {
      try { await snapshot.restore({networkPolicy: "blocked", mounts: [volume.at("/data")]}); throw Error("Old hook accepted new mounts"); }
      catch(error) { if(error.code !== "UNSUPPORTED" || error.effect !== "none") throw error; }
      if (restoreMetrics.prepares !== before.prepares || restoreMetrics.submits !== before.submits) throw Error("Old hook invoked for array");
    }
    try { await snapshot.restore({networkPolicy: "blocked", mounts: {"/data": {action: "share"}}}); throw Error("Legacy map accepted"); }
    catch(error) { if(error.code !== "INVALID_ARGUMENT" || error.effect !== "none") throw error; }
  } finally { await storage.close(); }
}
process.stdout.write("packed external adapter flow passed\\n");
`;

const temporary = await mkdtemp(join(tmpdir(), "beachside-packed-sdk-"));

const archives = join(temporary, "archives");

const fixture = new ProcessFixture();

try {
  await mkdir(archives);
  const packed = {};

  for (const [name, directory] of packages) packed[name] = await pack(directory);

  const archiveOverrides = Object.fromEntries(
    packages.map(([name]) => [name, `file:${packed[name]}`]),
  );

  const externalDir = join(temporary, "external-adapter");

  const adapterManifest = JSON.parse(
    await readFile(join(root, "packages/adapter/package.json"), "utf8"),
  );

  await mkdir(join(externalDir, "src"), { recursive: true });
  await writeFile(
    join(externalDir, "package.json"),
    JSON.stringify(
      {
        name: "@acme/beachside-adapter",
        version: "0.0.1",
        type: "module",
        files: ["dist"],
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
        peerDependencies: { "@beachside/adapter": "0.0.0" },
        overrides: { "@beachside/adapter": archiveOverrides["@beachside/adapter"] },
        dependencies: {
          "@beachside/adapter": archiveOverrides["@beachside/adapter"],
          zod: adapterManifest.dependencies.zod,
        },
      },
      null,
      2,
    ),
  );
  await writeFile(join(externalDir, "src/index.ts"), externalAdapterSource);
  await writeFile(
    join(externalDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        declaration: true,
        outDir: "dist",
        skipLibCheck: false,
        types: [],
      },
      include: ["src/index.ts"],
    }),
  );
  run("bun", ["install", "--no-save"], externalDir);
  run(join(root, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], externalDir);
  const externalManifest = JSON.parse(await readFile(join(externalDir, "package.json"), "utf8"));
  delete externalManifest.dependencies["@beachside/adapter"];
  delete externalManifest.overrides;
  await writeFile(join(externalDir, "package.json"), JSON.stringify(externalManifest, null, 2));
  const externalArchive = await pack(externalDir);

  const sdkDeps = { beachside: archiveOverrides["beachside"] };

  const customDeps = {
    ...sdkDeps,
    "@acme/beachside-adapter": `file:${externalArchive}`,
  };

  const directDeps = {
    ...sdkDeps,
    "@beachside-internal/provider-fake": archiveOverrides["@beachside-internal/provider-fake"],
  };

  const daytonaDeps = {
    ...sdkDeps,
    "@beachside/daytona": archiveOverrides["@beachside/daytona"],
  };

  const vercelDeps = { ...sdkDeps, "@beachside/vercel": archiveOverrides["@beachside/vercel"] };
  const vercel = join(temporary, "vercel-consumer");
  await consumer(vercel, vercelDeps, archiveOverrides, vercelSource);
  await checkTypes(vercel, "vercel");
  const vercelGraph = inspectGraph(vercel, ["beachside", "@beachside/vercel"]);

  if (
    vercelGraph.some(
      (name) => name.startsWith("@beachside-internal/") || name === "@vercel/sandbox",
    )
  )
    throw new Error("Vercel package leaked private or unused native dependencies");

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], vercel)}`);

  const modalDeps = {
    ...sdkDeps,
    "@beachside/modal": archiveOverrides["@beachside/modal"],
  };

  const boxd = join(temporary, "boxd-consumer");
  await consumer(
    boxd,
    { ...sdkDeps, "@beachside/boxd": archiveOverrides["@beachside/boxd"] },
    archiveOverrides,
    `
import { Beachside } from "beachside";
import { boxdAdapter } from "@beachside/boxd";
if (boxdAdapter.name !== "boxd") throw Error("External adapter identity mismatch");
if (boxdAdapter.config.parse({ org: "team" }).networkPolicy !== "internet") throw Error("Egress must default to internet");
try {
  await Beachside.connect({ adapter: boxdAdapter, config: { org: "team", network: "allowlist" }, credentials: { apiKey: "fixture" } });
  throw Error("Invalid configuration accepted");
} catch (error) { if (error.code !== "INVALID_ARGUMENT") throw error; }
console.log("Packed boxd imports and local validation passed without provider IO");
`,
  );
  await checkTypes(boxd, "boxd");
  inspectGraph(boxd, ["beachside", "@beachside/boxd"]);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], boxd)}`);

  const boat = join(temporary, "boat-consumer");
  await consumer(
    boat,
    { ...sdkDeps, "@beachside/boat": archiveOverrides["@beachside/boat"] },
    archiveOverrides,
    `
import { Beachside } from "beachside";
import { boatAdapter } from "@beachside/boat";
if (boatAdapter.name !== "boat") throw Error("External adapter identity mismatch");
if (boatAdapter.config.parse({}).networkPolicy !== "internet") throw Error("Egress must default to internet");
try {
  await Beachside.connect({ adapter: boatAdapter, config: { network: "blocked" }, credentials: { apiKey: "fixture" } });
  throw Error("Invalid configuration accepted");
} catch (error) { if (error.code !== "INVALID_ARGUMENT") throw error; }
console.log("Packed Boat imports and local validation passed without provider IO");
`,
  );
  await checkTypes(boat, "boat");
  inspectGraph(boat, ["beachside", "@beachside/boat"]);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], boat)}`);

  const runloop = join(temporary, "runloop-consumer");
  await consumer(
    runloop,
    { ...sdkDeps, "@beachside/runloop": archiveOverrides["@beachside/runloop"] },
    archiveOverrides,
    `
import { Beachside } from "beachside";
import { runloopAdapter } from "@beachside/runloop";
if (runloopAdapter.name !== "runloop") throw Error("External adapter identity mismatch");
if (runloopAdapter.config.parse({}).network !== "internet") throw Error("Egress must default to internet");
try {
  await Beachside.connect({ adapter: runloopAdapter, config: { lifecycle: { lifetimeSeconds: 600, idleSeconds: 300 } }, credentials: { apiKey: "fixture" } });
  throw Error("Invalid configuration accepted");
} catch (error) { if (error.code !== "INVALID_ARGUMENT") throw error; }
console.log("Packed Runloop imports and local validation passed without provider IO");
`,
  );
  await checkTypes(runloop, "runloop");
  inspectGraph(runloop, ["beachside", "@beachside/runloop"]);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], runloop)}`);

  const freestyle = join(temporary, "freestyle-consumer");
  await consumer(
    freestyle,
    { ...sdkDeps, "@beachside/freestyle": archiveOverrides["@beachside/freestyle"] },
    archiveOverrides,
    `
import { Beachside } from "beachside";
import { freestyleAdapter } from "@beachside/freestyle";
if (freestyleAdapter.name !== "freestyle") throw Error("External adapter identity mismatch");
if (freestyleAdapter.config.parse({}).network !== "internet") throw Error("Egress must default to internet");
try {
  await Beachside.connect({ adapter: freestyleAdapter, config: { image: "my-snapshot", resources: { vcpus: 2 } }, credentials: { apiKey: "fixture" } });
  throw Error("Invalid configuration accepted");
} catch (error) { if (error.code !== "INVALID_ARGUMENT") throw error; }
console.log("Packed Freestyle imports and local validation passed without provider IO");
`,
  );
  await checkTypes(freestyle, "freestyle");
  inspectGraph(freestyle, ["beachside", "@beachside/freestyle"]);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], freestyle)}`);

  const archil = join(temporary, "archil-consumer");
  await consumer(
    archil,
    { ...sdkDeps, "@beachside/archil": archiveOverrides["@beachside/archil"] },
    archiveOverrides,
    `
import { Beachside } from "beachside";
import { archilAdapter } from "@beachside/archil";
if (archilAdapter.name !== "archil") throw Error("External adapter identity mismatch");
if (archilAdapter.config.parse({}).network !== "internet") throw Error("Egress must default to internet");
if (archilAdapter.config.parse({}).region !== "aws-us-east-1") throw Error("Region must default to aws-us-east-1");
try {
  await Beachside.connect({ adapter: archilAdapter, config: { region: "gcp-us-central1" }, credentials: { apiKey: "fixture" } });
  throw Error("Invalid configuration accepted");
} catch (error) { if (error.code !== "INVALID_ARGUMENT") throw error; }
console.log("Packed Archil imports and local validation passed without provider IO");
`,
  );
  await checkTypes(archil, "archil");
  inspectGraph(archil, ["beachside", "@beachside/archil"]);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], archil)}`);

  const exeDevConsumer = join(temporary, "exe-dev-consumer");
  await consumer(
    exeDevConsumer,
    { ...sdkDeps, "@beachside/exe-dev": archiveOverrides["@beachside/exe-dev"] },
    archiveOverrides,
    `
import { Beachside } from "beachside";
import { exeDevAdapter } from "@beachside/exe-dev";
if (exeDevAdapter.name !== "exe-dev") throw Error("External adapter identity mismatch");
if (exeDevAdapter.config.parse({}).placement !== "default") throw Error("Placement must default to the account's");
try {
  await Beachside.connect({ adapter: exeDevAdapter, config: { network: "blocked" }, credentials: { token: "exe1.fixture" } });
  throw Error("Invalid configuration accepted");
} catch (error) { if (error.code !== "INVALID_ARGUMENT") throw error; }
console.log("Packed exe.dev imports and local validation passed without provider IO");
`,
  );
  await checkTypes(exeDevConsumer, "exe-dev");
  inspectGraph(exeDevConsumer, ["beachside", "@beachside/exe-dev"]);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], exeDevConsumer)}`);

  const upstash = join(temporary, "upstash-box-consumer");
  await consumer(
    upstash,
    { ...sdkDeps, "@beachside/upstash-box": archiveOverrides["@beachside/upstash-box"] },
    archiveOverrides,
    `
import { Beachside } from "beachside";
import { upstashBox, upstashBoxAdapter } from "@beachside/upstash-box";
if (upstashBoxAdapter.name !== "upstash-box" || !upstashBox({ apiKey: "fixture" }).bound)
  throw Error("External adapter identity mismatch");
try {
  await Beachside.connect({ adapter: upstashBoxAdapter, config: { resources: { vcpus: 100 } }, credentials: { apiKey: "fixture" } });
  throw Error("Unsupported size accepted");
} catch (error) { if (error.code !== "UNSUPPORTED") throw error; }
console.log("Packed Upstash Box imports and local validation passed without provider IO");
`,
  );
  await checkTypes(upstash, "upstash-box");
  inspectGraph(upstash, ["beachside", "@beachside/upstash-box"]);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], upstash)}`);

  const renderConsumer = join(temporary, "render-consumer");
  await consumer(
    renderConsumer,
    { ...sdkDeps, "@beachside/render": archiveOverrides["@beachside/render"] },
    archiveOverrides,
    `
import { Beachside } from "beachside";
import { render, renderAdapter } from "@beachside/render";
if (renderAdapter.name !== "render" || !render({ apiKey: "fixture", workspaceId: "tea-fixture0000001" }).bound)
  throw Error("External adapter identity mismatch");
try {
  await Beachside.connect({
    adapter: renderAdapter,
    config: { workspaceId: "tea-fixture0000001", resources: { vcpus: 100 } },
    credentials: { apiKey: "fixture" },
  });
  throw Error("Unsupported size accepted");
} catch (error) { if (error.code !== "UNSUPPORTED") throw error; }
console.log("Packed Render imports and local validation passed without provider IO");
`,
  );
  await checkTypes(renderConsumer, "render");
  inspectGraph(renderConsumer, ["beachside", "@beachside/render"]);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], renderConsumer)}`);

  // Exercise the separately maintained client with the packed SDK.
  const docs = join(root, "apps/docs");
  const externalClient = await pack(join(docs, "node_modules/@beachside/credential-client"));

  const credentialClient = join(temporary, "credential-client-consumer");
  await consumer(
    credentialClient,
    {
      ...sdkDeps,
      "@beachside/adapter": archiveOverrides["@beachside/adapter"],
      "@beachside/credential-client": `file:${externalClient}`,
      zod: "4.6.6",
    },
    archiveOverrides,
    await readFile(join(root, "packages/sdk-qualification/credential-client-packed.mjs"), "utf8"),
  );
  await checkTypes(credentialClient, "credential-client");
  inspectGraph(credentialClient, ["beachside", "@beachside/credential-client"]);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], credentialClient)}`);

  const e2bDeps = { ...sdkDeps, "@beachside/e2b": archiveOverrides["@beachside/e2b"] };

  const custom = join(temporary, "custom-consumer");
  const direct = join(temporary, "direct-consumer");
  const daytona = join(temporary, "daytona-consumer");
  const modal = join(temporary, "modal-consumer");
  const e2b = join(temporary, "e2b-consumer");
  const builtins = join(temporary, "builtins-consumer");
  const observability = join(temporary, "observability-consumer");
  await consumer(
    observability,
    {
      ...customDeps,
      "@opentelemetry/api": "1.9.1",
      "@opentelemetry/context-async-hooks": "2.11.0",
      "@opentelemetry/sdk-trace-node": "2.11.0",
      "@opentelemetry/sdk-trace-base": "2.11.0",
    },
    archiveOverrides,
    await readFile(join(root, "packages/sdk-qualification/observability/packed.mjs"), "utf8"),
  );
  await checkTypes(observability, "observability");

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], observability)}`);
  const core = join(temporary, "core-consumer");
  await consumer(
    core,
    sdkDeps,
    archiveOverrides,
    `import { Beachside, Image } from "beachside"; if (typeof Beachside.connect !== "function" || Image.prepared("base").kind !== "prepared") throw Error("Core imports failed");`,
  );
  const coreGraph = inspectGraph(core, ["beachside"]);

  if (coreGraph.includes("@beachside/credential-client"))
    throw Error("Core installed the optional credential client");

  if (
    coreGraph.some((name) =>
      ["@beachside/daytona", "@beachside/e2b", "e2b", "@beachside/modal", "modal"].includes(name),
    )
  )
    throw Error(`Core installed provider dependencies: ${coreGraph}`);

  for (const runtime of ["node", "bun"]) run(runtime, ["consumer.mjs"], core);
  await consumer(custom, customDeps, archiveOverrides, customSource);
  await consumer(direct, directDeps, archiveOverrides, directSource);
  await consumer(daytona, daytonaDeps, archiveOverrides, daytonaSource);

  const lifecycleExample = await Bun.build({
    entrypoints: [join(root, "apps/docs/examples/sandbox-suspend-resume.ts")],
    target: "node",
    external: ["beachside", "@beachside/daytona", "@beachside/e2b"],
    write: false,
  });

  if (!lifecycleExample.success) throw Error("Public lifecycle example compilation failed");
  await consumer(modal, modalDeps, archiveOverrides, modalSource);
  await consumer(e2b, e2bDeps, archiveOverrides, e2bSource);
  await consumer(builtins, { ...daytonaDeps, ...e2bDeps }, archiveOverrides, builtinsSource);
  await writeFile(
    join(builtins, "lifecycle-example.mjs"),
    await lifecycleExample.outputs[0].text(),
  );

  await writeFile(join(builtins, "daytona-example.mjs"), daytonaSource);

  for (const runtime of ["node", "bun"])
    run(runtime, ["daytona-example.mjs"], builtins, { PACKED_LIFECYCLE_EXAMPLE: "1" });
  await checkTypes(custom, "custom");
  await checkTypes(direct, "direct");
  await checkRecoveryTypes(builtins, root, run);
  await checkTypes(daytona, "daytona");
  await checkTypes(modal, "modal");
  await checkTypes(e2b, "e2b");
  await checkTypes(builtins, "builtins");
  await writeFile(
    join(builtins, "interactive-processes.ts"),
    await readFile(join(root, "apps/docs/examples/interactive-processes.ts"), "utf8"),
  );
  await writeFile(
    join(builtins, "text-streaming.ts"),
    await readFile(join(root, "apps/docs/examples/text-streaming.ts"), "utf8"),
  );
  await writeFile(
    join(builtins, "sandbox-renew.ts"),
    await readFile(join(root, "apps/docs/examples/sandbox-renew.ts"), "utf8"),
  );
  await writeFile(
    join(builtins, "sandbox-suspend-resume.ts"),
    await readFile(join(root, "apps/docs/examples/sandbox-suspend-resume.ts"), "utf8"),
  );
  await writeFile(
    join(builtins, "sandbox-preview.ts"),
    await readFile(join(root, "apps/docs/examples/sandbox-preview.ts"), "utf8"),
  );
  await writeFile(
    join(builtins, "directory-files.ts"),
    await readFile(join(root, "apps/docs/examples/directory-files.ts"), "utf8"),
  );
  await writeFile(
    join(builtins, "process-output-types.ts"),
    await readFile(join(root, "packages/sdk-qualification/process-output-types.ts"), "utf8"),
  );
  await writeFile(
    join(builtins, "streaming-tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        skipLibCheck: false,
        types: [],
      },
      include: [
        "process-output-types.ts",
        "text-streaming.ts",
        "interactive-processes.ts",
        "sandbox-renew.ts",
        "sandbox-suspend-resume.ts",
        "sandbox-preview.ts",
        "directory-files.ts",
      ],
    }),
  );
  run(join(root, "node_modules/.bin/tsc"), ["-p", "streaming-tsconfig.json"], builtins);
  await writeFile(
    join(builtins, "streaming.mjs"),
    await readFile(join(root, "packages/sdk-qualification/streaming-packed.mjs"), "utf8"),
  );

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["streaming.mjs"], builtins)}`);
  await writeFile(
    join(builtins, "interactive-processes.mjs"),
    await readFile(
      join(root, "packages/sdk-qualification/interactive-processes-packed.mjs"),
      "utf8",
    ),
  );

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["interactive-processes.mjs"], builtins)}`);
  await writeFile(
    join(builtins, "directories.mjs"),
    await readFile(join(root, "packages/sdk-qualification/directory-packed.mjs"), "utf8"),
  );

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["directories.mjs"], builtins)}`);
  await writeFile(
    join(builtins, "process-extensions.mjs"),
    await readFile(join(root, "packages/sdk-qualification/process-extensions-packed.mjs"), "utf8"),
  );

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["process-extensions.mjs"], builtins)}`);
  inspectGraph(custom, ["beachside", "@acme/beachside-adapter"]);
  inspectGraph(direct, ["beachside", "@beachside-internal/provider-fake"]);
  const daytonaGraph = inspectGraph(daytona, ["beachside", "@beachside/daytona"]);

  if (daytonaGraph.includes("e2b") || daytonaGraph.includes("@beachside/e2b"))
    throw new Error("Daytona installed E2B");
  const modalGraph = inspectGraph(modal, ["beachside", "@beachside/modal"]);
  const e2bGraph = inspectGraph(e2b, ["beachside", "@beachside/e2b"]);

  if (e2bGraph.includes("@beachside/daytona")) throw new Error("E2B installed Daytona");
  const publicSdkGraph = inspectGraph(builtins, ["beachside"]);

  if (publicSdkGraph.some((name) => name.startsWith("@beachside-internal/")))
    throw new Error(`SDK package leaked a private workspace dependency: ${publicSdkGraph}`);

  if (modalGraph.some((name) => name.startsWith("@beachside-internal/")))
    throw new Error(`Modal package leaked a private workspace dependency: ${modalGraph}`);

  if (
    publicSdkGraph.some((name) =>
      [
        "modal",
        "@beachside/modal",
        "@grpc/grpc-js",
        "e2b",
        "@beachside/e2b",
        "@beachside/daytona",
        "@beachside/vercel",
        "tar-stream",
      ].includes(name),
    )
  )
    throw new Error(`SDK package retained Modal dependencies: ${publicSdkGraph}`);

  console.log(
    `Runtimes: Node ${run("node", ["--version"], direct)}, Bun ${run("bun", ["--version"], direct)}`,
  );
  await fixture.startFake();

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], custom)}`);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], daytona)}`);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], modal)}`);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], e2b)}`);

  for (const runtime of ["node", "bun"])
    console.log(`${runtime}: ${run(runtime, ["consumer.mjs"], builtins)}`);

  for (const runtime of ["node", "bun"]) {
    await fixture.fakeControl("/_test/seed", {
      submissionId: "*",
      action: "exec",
      behavior: "normal",
      command: {
        command: { kind: "argv", argv: ["fixture", "packed"] },
        exitCode: 0,
        stdoutBase64: Buffer.from([255, 0, 128, 97]).toString("base64"),
      },
    });
    await fixture.fakeControl("/_test/seed", {
      submissionId: "*",
      action: "exec",
      behavior: "normal",
      command: {
        command: { kind: "argv", argv: ["fixture", "json"] },
        exitCode: 0,
        stdoutBase64: Buffer.from(JSON.stringify({ payload: "x".repeat(20_000) })).toString(
          "base64",
        ),
        stderrBase64: Buffer.from("diagnostic").toString("base64"),
      },
    });
    console.log(
      `${runtime}: ${run(runtime, ["consumer.mjs"], direct, { FAKE_URL: fixture.fakeUrl, FAKE_TOKEN: fixture.fakeToken })}`,
    );
  }

  // The packed CLI installs on its own, finds a configured adapter module and drives the fake.
  const cli = join(temporary, "cli-consumer");
  await consumer(
    cli,
    {
      "@beachside/cli": archiveOverrides["@beachside/cli"],
      "@beachside-internal/provider-fake": archiveOverrides["@beachside-internal/provider-fake"],
    },
    archiveOverrides,
    `import { createFakeAdapter } from "@beachside-internal/provider-fake/adapter";
export const fake = createFakeAdapter({ url: process.env.FAKE_URL, token: process.env.FAKE_TOKEN });
`,
  );
  await writeFile(
    join(cli, "beachside.json"),
    JSON.stringify({
      default: "fake",
      profiles: { fake: { module: "./consumer.mjs", export: "fake" } },
    }),
  );
  const cliGraph = inspectGraph(cli, ["@beachside/cli"]);

  if (cliGraph.some((name) => name.startsWith("@beachside-internal/") || forbidden.has(name)))
    throw new Error(`CLI package leaked private dependencies: ${cliGraph}`);

  const cliVersion = JSON.parse(
    await readFile(join(root, "packages/cli/package.json"), "utf8"),
  ).version;

  const cliEnv = {
    HOME: cli,
    XDG_CONFIG_HOME: "",
    BEACHSIDE_CONFIG: join(cli, "beachside.json"),
    BEACHSIDE_STATE_DIR: join(cli, "state"),
    FAKE_URL: fixture.fakeUrl,
    FAKE_TOKEN: fixture.fakeToken,
  };

  for (const runtime of ["node", "bun"]) {
    const beachside = (...args) =>
      run(runtime, ["node_modules/@beachside/cli/dist/main.js", ...args], cli, cliEnv);

    if (beachside("--version") !== cliVersion) throw new Error(`${runtime}: CLI version differs`);

    if (JSON.parse(beachside("schema")).cliVersion !== cliVersion)
      throw new Error(`${runtime}: CLI schema version differs`);

    if (!/^\d+\.\d+\.\d+/.test(beachside("board", "version")))
      throw new Error(`${runtime}: beachside board does not load beachbar`);

    await fixture.fakeControl("/_test/seed", {
      submissionId: "*",
      action: "exec",
      behavior: "normal",
      command: {
        command: { kind: "argv", argv: ["cli", "packed"] },
        exitCode: 0,
        stdoutBase64: Buffer.from("packed cli\n").toString("base64"),
      },
    });

    const result = JSON.parse(
      beachside("run", "--json", "--prepared", "fake-starter", "--", "cli", "packed"),
    );

    if (!result.ok || result.data.stdout !== "packed cli\n" || result.data.sandbox.kept)
      throw new Error(`${runtime}: packed CLI run failed: ${JSON.stringify(result)}`);

    if (JSON.parse(beachside("ls", "--json")).data.sandboxes.length)
      throw new Error(`${runtime}: packed CLI run left a store record`);
    console.log(`${runtime}: packed CLI run passed`);
  }

  console.log(
    `Packed consumer graph: ${inspectGraph(direct, ["beachside", "@beachside-internal/provider-fake"]).join(", ")}`,
  );
} finally {
  await fixture.close();
  await rm(temporary, { recursive: true, force: true });
}
