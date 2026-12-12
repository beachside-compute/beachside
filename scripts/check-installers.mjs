import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

const artifacts = process.env.RELEASE_ARTIFACTS;

if (!artifacts) throw new Error("RELEASE_ARTIFACTS must point to qualified tarballs");

const metadata = JSON.parse(readFileSync(join(artifacts, "release-metadata.json"), "utf8"));

const packagePaths = JSON.parse(readFileSync(join(root, "scripts/release-packages.json"), "utf8"));

const selected = new Map(
  packagePaths.map((path) => {
    const manifest = JSON.parse(readFileSync(join(root, path, "package.json"), "utf8"));
    const item = metadata.packages.find((entry) => entry.name === manifest.name);

    if (!item) throw new Error(`Release metadata lacks ${manifest.name}`);

    return [manifest.name, { manifest, tarball: `file:${join(artifacts, item.archive)}` }];
  }),
);

for (const name of [
  "@beachside/adapter",
  "beachside",
  "@beachside/daytona",
  "@beachside/e2b",
  "@beachside/vercel",
  "@beachside/boxd",
  "@beachside/boat",
  "@beachside/freestyle",
  "@beachside/archil",
  "@beachside/exe-dev",
  "@beachside/upstash-box",
  "@beachside/render",
  "@beachside/modal",
  "@beachside/cli",
])
  if (!selected.has(name)) throw new Error(`Release graph lacks ${name}`);

const sdkName = selected.get("beachside").manifest.name;

const adapterName = selected.get("@beachside/adapter").manifest.name;

const cases = [
  {
    name: "adapter",
    packageName: adapterName,
    overrides: [],
    runtime: `
import { defineAdapter } from ${JSON.stringify(adapterName)};
import { adapterSuite } from ${JSON.stringify(`${adapterName}/testing`)};
if (typeof defineAdapter !== "function" || typeof adapterSuite !== "function")
  throw new Error("Packed adapter import failed");
`,
    types: `
import { defineAdapter } from ${JSON.stringify(adapterName)};
import { adapterSuite } from ${JSON.stringify(`${adapterName}/testing`)};
const definition: typeof defineAdapter = defineAdapter;
const suite: typeof adapterSuite = adapterSuite;
void [definition, suite];
`,
  },
  {
    name: "sdk",
    packageName: sdkName,
    overrides: [adapterName],
    runtime: `
import { Beachside, Image } from ${JSON.stringify(sdkName)};

if (typeof Beachside.connect !== "function" ||
    Image.prepared("fixture").kind !== "prepared")
  throw new Error("Packed SDK import failed");
`,
    types: `
import { Beachside, Image } from ${JSON.stringify(sdkName)};

const direct: typeof Beachside.connect = Beachside.connect;

const image = Image.prepared("fixture");
void [direct, image];
`,
  },
];

for (const provider of ["daytona", "e2b"]) {
  const options =
    provider === "daytona" ? { apiKey: "fixture", target: "us" } : { apiKey: "fixture" };

  cases.push({
    name: provider,
    packageName: `@beachside/${provider}`,
    overrides: [adapterName],
    runtime: `import { ${provider} } from "@beachside/${provider}"; if (!${provider}(${JSON.stringify(options)}).bound) throw Error("Unbound factory");`,
    types: `import { ${provider} } from "@beachside/${provider}"; const bound = ${provider}(${JSON.stringify(options)}); void bound;`,
  });
}

cases.push({
  name: "vercel",
  packageName: "@beachside/vercel",
  overrides: [adapterName],
  runtime: `import { vercelAdapter, createVercelAdapter } from "@beachside/vercel";
if (vercelAdapter.name !== "vercel" || createVercelAdapter().name !== "vercel") throw Error("Invalid Vercel definition");
vercelAdapter.config.parse({ teamId: "team", projectId: "project" });`,
  types: `import { vercelAdapter, createVercelAdapter } from "@beachside/vercel";
const definition: typeof vercelAdapter = createVercelAdapter(); void definition;`,
});

cases.push({
  name: "boxd",
  packageName: "@beachside/boxd",
  overrides: [adapterName],
  runtime: `import { boxdAdapter } from "@beachside/boxd"; if (boxdAdapter.name !== "boxd") throw Error("Unexpected adapter");`,
  types: `import { boxdAdapter } from "@beachside/boxd"; const name: string = boxdAdapter.name; void name;`,
});

cases.push({
  name: "boat",
  packageName: "@beachside/boat",
  overrides: [adapterName],
  runtime: `import { boatAdapter } from "@beachside/boat"; if (boatAdapter.name !== "boat") throw Error("Unexpected adapter");`,
  types: `import { boatAdapter } from "@beachside/boat"; const name: string = boatAdapter.name; void name;`,
});

cases.push({
  name: "freestyle",
  packageName: "@beachside/freestyle",
  overrides: [adapterName],
  runtime: `import { freestyleAdapter } from "@beachside/freestyle"; if (freestyleAdapter.name !== "freestyle") throw Error("Unexpected adapter");`,
  types: `import { freestyleAdapter } from "@beachside/freestyle"; const name: string = freestyleAdapter.name; void name;`,
});

cases.push({
  name: "archil",
  packageName: "@beachside/archil",
  overrides: [adapterName],
  runtime: `import { archilAdapter } from "@beachside/archil"; if (archilAdapter.name !== "archil") throw Error("Unexpected adapter");`,
  types: `import { archilAdapter } from "@beachside/archil"; const name: string = archilAdapter.name; void name;`,
});

cases.push({
  name: "exe-dev",
  packageName: "@beachside/exe-dev",
  overrides: [adapterName],
  runtime: `import { exeDevAdapter } from "@beachside/exe-dev"; if (exeDevAdapter.name !== "exe-dev") throw Error("Unexpected adapter");`,
  types: `import { exeDevAdapter } from "@beachside/exe-dev"; const name: string = exeDevAdapter.name; void name;`,
});

cases.push({
  name: "upstash-box",
  packageName: "@beachside/upstash-box",
  overrides: [adapterName],
  runtime: `import { upstashBoxAdapter } from "@beachside/upstash-box"; if (upstashBoxAdapter.name !== "upstash-box") throw Error("Unexpected adapter");`,
  types: `import { upstashBox } from "@beachside/upstash-box"; const adapter = upstashBox({ apiKey: "fixture" }); void adapter;`,
});

cases.push({
  name: "render",
  packageName: "@beachside/render",
  overrides: [adapterName],
  runtime: `import { renderAdapter } from "@beachside/render"; if (renderAdapter.name !== "render") throw Error("Unexpected adapter");`,
  types: `import { render } from "@beachside/render"; const adapter = render({ apiKey: "fixture", workspaceId: "tea-fixture0000001" }); void adapter;`,
});

cases.push({
  name: "modal",
  packageName: "@beachside/modal",
  overrides: [adapterName],
  runtime: `import { modalAdapter } from "@beachside/modal"; if (modalAdapter.name !== "modal") throw Error("Unexpected adapter");`,
  types: `import { modalAdapter } from "@beachside/modal"; const name: string = modalAdapter.name; void name;`,
});

const cliVersion = selected.get("@beachside/cli").manifest.version;

// The CLI is a binary, not a library: each installer must link `beachside` and run it.
cases.push({
  name: "cli",
  packageName: "@beachside/cli",
  overrides: [adapterName, sdkName],
  runtime: `import { execFileSync } from "node:child_process";
const output = execFileSync("node_modules/.bin/beachside", ["--version"], { encoding: "utf8" });
if (output.trim() !== ${JSON.stringify(cliVersion)}) throw Error(\`Unexpected CLI version \${output}\`);`,
  types: "export {};",
});

const temporary = mkdtempSync(join(tmpdir(), "beachside-installers-"));

function run(command, args, cwd, extraEnv = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdout = [];
    const stderr = [];

    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) =>
      rejectRun(new Error(`${command} ${args.join(" ")} failed in ${cwd}:\n${error}`)),
    );
    child.on("close", (code) => {
      if (code === 0) {
        resolveRun();
      } else {
        rejectRun(
          new Error(
            `${command} ${args.join(" ")} failed in ${cwd}:\n${Buffer.concat(stdout).toString("utf8")}${Buffer.concat(stderr).toString("utf8")}`,
          ),
        );
      }
    });
  });
}

async function runScenario(installer, scenario, workerIndex) {
  const directory = join(temporary, installer, scenario.name);

  const overrides = Object.fromEntries(
    scenario.overrides.map((name) => {
      if (!selected.get(scenario.packageName).manifest.dependencies?.[name])
        throw new Error(`${scenario.packageName} does not declare ${name}`);

      return [name, selected.get(name).tarball];
    }),
  );

  const packageFile = {
    name: `beachside-installer-${installer}-${scenario.name}`,
    private: true,
    type: "module",
    dependencies: { [scenario.packageName]: selected.get(scenario.packageName).tarball },
    overrides,
  };

  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify(packageFile, null, 2));

  if (installer === "pnpm" && Object.keys(overrides).length > 0) {
    const lines = Object.entries(overrides).map(
      ([name, value]) => `  ${JSON.stringify(name)}: ${JSON.stringify(value)}`,
    );

    writeFileSync(join(directory, "pnpm-workspace.yaml"), `overrides:\n${lines.join("\n")}\n`);
  }

  writeFileSync(join(directory, "consumer.mjs"), scenario.runtime);
  writeFileSync(join(directory, "consumer.ts"), scenario.types);

  writeFileSync(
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
      include: ["consumer.ts"],
    }),
  );

  // Isolate npm's cache per worker slot so parallel npm installs never contend on ~/.npm locks.
  const installerEnv =
    installer === "npm" ? { npm_config_cache: join(temporary, `.npm-cache-${workerIndex}`) } : {};

  await run(installer, ["install", "--ignore-scripts"], directory, installerEnv);
  await run(join(root, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], directory);
  await run("node", ["consumer.mjs"], directory);
  await run("bun", ["consumer.mjs"], directory);

  console.log(
    `${installer} installed isolated ${scenario.name}; strict types and runtime imports passed`,
  );
}

try {
  const jobs = [];

  for (const installer of ["npm", "pnpm", "bun"]) {
    for (const scenario of cases) jobs.push({ installer, scenario });
  }

  const concurrency = Math.max(
    1,
    Math.min(
      jobs.length,
      Number(process.env.BEACHSIDE_INSTALLER_CONCURRENCY) || availableParallelism(),
    ),
  );

  let cursor = 0;

  await Promise.all(
    Array.from({ length: concurrency }, async (_, workerIndex) => {
      while (cursor < jobs.length) {
        const job = jobs[cursor++];

        if (!job) break;
        await runScenario(job.installer, job.scenario, workerIndex);
      }
    }),
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
