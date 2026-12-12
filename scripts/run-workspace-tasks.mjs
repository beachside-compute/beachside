import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

const providerDirs = [
  "packages/providers/fake",
  "packages/providers/daytona",
  "packages/providers/e2b",
  "packages/providers/modal",
  "packages/providers/boxd",
  "packages/providers/boat",
  "packages/providers/freestyle",
  "packages/providers/archil",
  "packages/providers/exe-dev",
  "packages/providers/upstash-box",
  "packages/providers/render",
  "packages/providers/vercel",
];

// Build graph matching the original sequential `build:packages` chain, expressed as dependencies
// so independent provider builds (and `sdk` once its inputs finish) run concurrently.
const buildGraph = [
  { dir: "packages/adapter", deps: [] },
  { dir: "packages/provider-spi", deps: ["packages/adapter"] },
  ...providerDirs.map((dir) => ({
    dir,
    deps: ["packages/adapter", "packages/provider-spi"],
  })),
  {
    dir: "packages/sdk",
    deps: [
      "packages/adapter",
      "packages/providers/fake",
      "packages/providers/daytona",
      "packages/providers/e2b",
    ],
  },
  {
    dir: "packages/cli",
    deps: ["packages/adapter", "packages/sdk", ...providerDirs],
  },
];

// Longest tasks first so `apps/docs` overlaps with the shorter `tsc` checks on multi-core runners.
const checkDirs = [
  "apps/docs",
  "packages/cli",
  "packages/sdk",
  "packages/providers/daytona",
  "packages/providers/e2b",
  "packages/providers/fake",
  "packages/adapter",
  "packages/provider-spi",
  "examples",
  "packages/providers/boxd",
  "packages/providers/boat",
  "packages/providers/freestyle",
  "packages/providers/archil",
  "packages/providers/exe-dev",
  "packages/providers/upstash-box",
  "packages/providers/render",
  "packages/providers/vercel",
];

function runScript(dir, script) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn("bun", ["run", "--cwd", dir, script], {
      cwd: root,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks = [];

    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      const output = Buffer.concat(chunks).toString("utf8");

      if (code === 0) {
        resolveRun();
      } else {
        const message = output.trim()
          ? `${dir} (${script}) failed with exit code ${code}:\n${output}`
          : `${dir} (${script}) failed with exit code ${code}`;

        rejectRun(new Error(message));
      }
    });
  });
}

async function runGraph(nodes, script, concurrency) {
  const remaining = new Map(nodes.map((node) => [node.dir, new Set(node.deps)]));
  const completed = new Set();
  const inFlight = new Set();
  const order = nodes.map((node) => node.dir);
  let failed = null;

  await new Promise((resolveAll, rejectAll) => {
    const schedule = () => {
      if (failed) {
        if (inFlight.size === 0) rejectAll(failed);

        return;
      }

      if (completed.size === nodes.length) {
        resolveAll();

        return;
      }

      while (inFlight.size < concurrency) {
        const next = order.find(
          (dir) => !completed.has(dir) && !inFlight.has(dir) && remaining.get(dir)?.size === 0,
        );

        if (!next) break;
        inFlight.add(next);
        runScript(next, script)
          .then(() => {
            inFlight.delete(next);
            completed.add(next);

            for (const deps of remaining.values()) deps.delete(next);

            schedule();
          })
          .catch((error) => {
            inFlight.delete(next);
            failed ??= error;
            schedule();
          });
      }
    };

    schedule();
  });
}

const mode = process.argv[2];
const skipDocs = process.argv.includes("--skip-docs");

const concurrency = Math.max(
  1,
  Number(process.env.BEACHSIDE_TASK_CONCURRENCY) || availableParallelism(),
);

if (mode === "build") {
  await runGraph(buildGraph, "build", concurrency);
} else if (mode === "check") {
  const targets = skipDocs ? checkDirs.filter((dir) => dir !== "apps/docs") : checkDirs;

  await runGraph(
    targets.map((dir) => ({ dir, deps: [] })),
    "check",
    concurrency,
  );
} else {
  console.error("Usage: bun scripts/run-workspace-tasks.mjs <build|check> [--skip-docs]");
  process.exit(1);
}
