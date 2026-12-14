import { createCredentialBroker, githubActionsOidc } from "@beachside/credential-client";
import { spawnSync } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  connectBoxd,
  DEFAULT_FX_DIR,
  DEFAULT_LIFETIME_SECONDS,
  LABEL_KEY,
  redact,
  required,
  run,
  selectGateway,
  sh,
  type Box,
  type SelectedGateway,
} from "./shared";

export const WORKDIR = "/tmp/test-pruner-repo";

export const PROMPT_PATH = "/tmp/test-pruner-prompt.md";

export const REPORT_PATH = "/tmp/test-pruner-report.json";

export const PATCH_PATH = "/tmp/test-pruner.patch";

export const DEFAULT_MAX_FILES = 8;

export const DEFAULT_MAX_PRUNES = 5;

export const DEFAULT_LOOKBACK_DAYS = 30;

export const DEFAULT_TEST_COMMAND = "bun test";

const TEST_FILE_PATTERN = /(^|\/)(__tests__\/.+|.+\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs))$/;

export type PruneCategory = "mock-mirror" | "duplicate" | "assertion-free" | "over-specified";

export interface RemovedTest {
  file: string;
  testName: string;
  category: PruneCategory;
  reason: string;
  coveredBy: string;
}

export interface PruneReport {
  summary: string;
  testsPassed: boolean;
  removed: RemovedTest[];
}

export interface PruneOptions {
  repository: string;
  commitSha: string;
  candidateFiles: string[];
  setupCommand?: string;
  testCommand: string;
  promptTemplate: string;
  maxPrunes: number;
  fxVersion?: string;
  gateway: SelectedGateway;
  debug?: boolean;
}

export interface PruneResult {
  patch: string | null;
  changedFiles: string[];
  report: PruneReport;
}

/** Pick up to `maxFiles` unique test files from a list of repository paths. */
export function selectCandidateTestFiles(paths: readonly string[], maxFiles: number): string[] {
  const seen = new Set<string>();
  const selected: string[] = [];

  for (const raw of paths) {
    const file = raw.trim();

    if (!file || seen.has(file)) continue;

    if (!TEST_FILE_PATTERN.test(file)) continue;

    seen.add(file);
    selected.push(file);

    if (selected.length >= maxFiles) break;
  }

  return selected;
}

export function renderPrompt(
  template: string,
  values: {
    candidateFiles: readonly string[];
    testCommand: string;
    maxPrunes: number;
    reportPath: string;
  },
): string {
  const fileList = values.candidateFiles.map((file) => `- ${file}`).join("\n");

  return template
    .replaceAll("{{TEST_FILES}}", fileList)
    .replaceAll("{{TEST_COMMAND}}", values.testCommand)
    .replaceAll("{{MAX_PRUNES}}", String(values.maxPrunes))
    .replaceAll("{{REPORT_PATH}}", values.reportPath);
}

/** Build the shell snippet that installs `fx` once into `$HOME/.fx/bin`. */
export function installFxScript(fxVersion?: string): string {
  const versionArg = fxVersion ? ` -s -- ${shellQuote(fxVersion)}` : "";

  return [
    "set -eu",
    `export FX_INSTALL_DIR="${DEFAULT_FX_DIR}"`,
    'if [ ! -x "$FX_INSTALL_DIR/fx" ]; then',
    `  curl -fsSL https://fx.sh/setup.sh | bash${versionArg}`,
    "fi",
    '"$FX_INSTALL_DIR/fx" --version',
  ].join("\n");
}

/** Build the shell snippet that maps the broker grant env vars into `fx` and invokes `fx ask`. */
export function fxRunScript(gateway: SelectedGateway): string {
  const lines = ["set -eu", `export PATH="${DEFAULT_FX_DIR}:$PATH"`];

  if (gateway.mode === "vercel") {
    lines.push('FX_KEY=""');

    for (const prefix of gateway.prefixes) {
      lines.push(
        `if [ -z "$FX_KEY" ] && [ -n "\${${prefix}_API_KEY:-}" ]; then FX_KEY="$${prefix}_API_KEY"; fi`,
      );
    }

    lines.push(
      `if [ -z "$FX_KEY" ]; then echo "Missing ${gateway.prefixes.map((p) => `${p}_API_KEY`).join(" or ")} from broker grant." >&2; exit 1; fi`,
      'export AI_GATEWAY_API_KEY="$FX_KEY"',
    );
  } else {
    lines.push('FX_BASE=""', 'FX_KEY=""');

    for (const prefix of gateway.prefixes) {
      lines.push(
        `if [ -z "$FX_BASE" ] && [ -n "\${${prefix}_BASE_URL:-}" ]; then FX_BASE="$${prefix}_BASE_URL"; FX_KEY="\${${prefix}_API_KEY:-}"; fi`,
      );
    }

    lines.push(
      `if [ -z "$FX_BASE" ] || [ -z "$FX_KEY" ]; then echo "Missing ${gateway.prefixes.map((p) => `${p}_BASE_URL/${p}_API_KEY`).join(" or ")} from broker grant." >&2; exit 1; fi`,
      'export OPENAI_BASE_URL="$FX_BASE"',
      'export OPENAI_API_KEY="$FX_KEY"',
    );
  }

  lines.push(
    `exec fx ask --full-access --json --model ${shellQuote(gateway.model)} < ${shellQuote(PROMPT_PATH)}`,
  );

  return lines.join("\n");
}

export function cloneCommitScript(repository: string, commitSha: string): string {
  const url = `https://github.com/${repository}.git`;

  return [
    "set -eu",
    `rm -rf ${shellQuote(WORKDIR)}`,
    `mkdir -p ${shellQuote(WORKDIR)}`,
    `cd ${shellQuote(WORKDIR)}`,
    "git init -q",
    `git remote add origin ${shellQuote(url)}`,
    `git fetch --depth=1 origin ${shellQuote(commitSha)}`,
    "git checkout -q FETCH_HEAD",
  ].join("\n");
}

/** Verify every changed path belongs to the allowed candidate test file set. */
export function validateChangedFiles(
  changedFiles: readonly string[],
  candidateFiles: readonly string[],
): void {
  const allowed = new Set(candidateFiles);
  const forbidden: string[] = [];

  for (const file of changedFiles) {
    if (!allowed.has(file)) forbidden.push(file);
  }

  if (forbidden.length > 0) {
    throw new Error(
      `fx modified files outside the allowed test slice: ${forbidden.join(", ")}. Refusing patch.`,
    );
  }
}

const nonEmptyTrimmed = z.string().trim().min(1);

const removedTestSchema = z.object({
  file: nonEmptyTrimmed,
  testName: nonEmptyTrimmed,
  category: z.enum(["mock-mirror", "duplicate", "assertion-free", "over-specified"]),
  reason: nonEmptyTrimmed,
  coveredBy: nonEmptyTrimmed,
});

const pruneReportSchema = z.object({
  summary: nonEmptyTrimmed,
  testsPassed: z.boolean(),
  removed: z.array(removedTestSchema),
});

/** Validate the structured JSON report written by `fx`. */
export function parseReport(raw: string): PruneReport {
  return pruneReportSchema.parse(JSON.parse(raw));
}

export function formatPullRequestBody(report: PruneReport, testCommand: string): string {
  const lines = [
    "Weekly automated test audit run with [`vercel-labs/fx`](https://github.com/vercel-labs/fx) inside a [boxd](https://beachside.run/docs/providers/boxd/) sandbox.",
    "",
    report.summary,
    "",
    `Verified after edits with \`${testCommand}\` (exit 0).`,
  ];

  if (report.removed.length > 0) {
    lines.push(
      "",
      "| File | Test | Category | Why removed | Still covered by |",
      "| --- | --- | --- | --- | --- |",
    );

    for (const item of report.removed) {
      lines.push(
        `| \`${escapeCell(item.file)}\` | ${escapeCell(item.testName)} | \`${item.category}\` | ${escapeCell(item.reason)} | ${escapeCell(item.coveredBy)} |`,
      );
    }
  }

  lines.push(
    "",
    "_Review carefully before merging. To customize the rubric, edit `recipes/test-pruner/PROMPT.md` or set `TEST_PRUNER_PROMPT`._",
  );

  return `${lines.join("\n")}\n`;
}

/**
 * Execute one test-pruning run inside a boxd sandbox: install `fx`, check out the commit,
 * run optional repo setup, invoke `fx ask`, verify only allowed test files changed, independently
 * re-run the test command, and read back the git patch and report.
 */
export async function pruneTests(
  box: Box,
  options: PruneOptions,
  signal: AbortSignal,
): Promise<PruneResult> {
  await sh(box, installFxScript(options.fxVersion), "Installing fx", signal);
  await sh(
    box,
    cloneCommitScript(options.repository, options.commitSha),
    "Cloning repository",
    signal,
  );

  if (options.setupCommand) {
    await sh(box, options.setupCommand, "Installing repository dependencies", signal, {
      cwd: WORKDIR,
      deadlineSeconds: 600,
    });
  }

  const prompt = renderPrompt(options.promptTemplate, {
    candidateFiles: options.candidateFiles,
    testCommand: options.testCommand,
    maxPrunes: options.maxPrunes,
    reportPath: REPORT_PATH,
  });

  await box.writeFile(PROMPT_PATH, new TextEncoder().encode(prompt), { signal });

  console.log(
    `Auditing ${options.candidateFiles.length} test file(s) with fx (${options.gateway.model} via ${options.gateway.name}).`,
  );

  const fxResult = await run(
    box,
    {
      command: { kind: "argv", argv: ["/bin/sh", "-c", fxRunScript(options.gateway)] },
      cwd: WORKDIR,
      deadlineSeconds: 900,
      maxOutputBytes: 262_144,
    },
    signal,
  );

  if (options.debug) process.stdout.write(redact(fxResult.stdoutText({ full: true })));
  else
    console.log(
      `fx exited with ${fxResult.exitCode} after printing ${fxResult.stdout.length} bytes.`,
    );

  if (fxResult.exitCode !== 0) {
    const stderr = redact(fxResult.stderrText({ full: true }));

    process.stderr.write(
      `${(options.debug ? stderr : stderr.split("\n").slice(-20).join("\n")).trim()}\n`,
    );
    throw new Error(`fx exited with ${fxResult.exitCode}.`);
  }

  const statusResult = await sh(
    box,
    "git status --porcelain --untracked-files=all",
    "Checking changed files",
    signal,
    { cwd: WORKDIR },
  );

  const changedFiles: string[] = [];

  for (const line of statusResult.stdoutText({ full: true }).split("\n")) {
    if (!line.trim()) continue;

    // `git status --porcelain` prefixes two status chars and a space before the path.
    const filePath = line.slice(3).trim();

    if (filePath) changedFiles.push(filePath);
  }

  validateChangedFiles(changedFiles, options.candidateFiles);

  const reportBytes = await box.readFile(REPORT_PATH, { signal });
  const report = parseReport(new TextDecoder().decode(reportBytes));

  if (changedFiles.length === 0) {
    return { patch: null, changedFiles: [], report };
  }

  if (report.removed.length > options.maxPrunes) {
    throw new Error(
      `fx removed ${report.removed.length} tests, exceeding the cap of ${options.maxPrunes}.`,
    );
  }

  // Independently re-verify the test suite outside `fx` before accepting the patch.
  await sh(box, options.testCommand, "Verifying test suite after pruning", signal, {
    cwd: WORKDIR,
    deadlineSeconds: 600,
  });

  await sh(box, `git diff > ${shellQuote(PATCH_PATH)}`, "Exporting git patch", signal, {
    cwd: WORKDIR,
  });

  const patchBytes = await box.readFile(PATCH_PATH, { signal });
  const patch = new TextDecoder().decode(patchBytes);

  return {
    patch: patch.trim() ? patch : null,
    changedFiles,
    report: { ...report, testsPassed: true },
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function gitLines(args: string[]): string[] {
  const result = spawnSync("git", args, { encoding: "utf8" });

  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);

  const lines: string[] = [];

  for (const line of result.stdout.split("\n")) {
    const trimmed = line.trim();

    if (trimmed) lines.push(trimmed);
  }

  return lines;
}

export function discoverCandidateFiles(
  env: Record<string, string | undefined>,
  maxFiles: number,
  runGit: (args: string[]) => string[] = gitLines,
): string[] {
  const explicit = env.TEST_PRUNER_FILES?.trim();

  if (explicit) {
    return selectCandidateTestFiles(explicit.split(/[\n,]+/), maxFiles);
  }

  const lookbackDays = Number(env.TEST_PRUNER_LOOKBACK_DAYS?.trim()) || DEFAULT_LOOKBACK_DAYS;

  const recent = runGit([
    "log",
    `--since=${lookbackDays} days ago`,
    "--name-only",
    "--pretty=format:",
    "--diff-filter=AM",
  ]);

  return selectCandidateTestFiles(recent, maxFiles);
}

export function defaultOutDir(env: Record<string, string | undefined>): string {
  return (
    env.TEST_PRUNER_OUT_DIR?.trim() || join(env.RUNNER_TEMP?.trim() || tmpdir(), "test-pruner")
  );
}

async function main() {
  const maxFiles = Number(process.env.TEST_PRUNER_MAX_FILES?.trim()) || DEFAULT_MAX_FILES;
  const maxPrunes = Number(process.env.TEST_PRUNER_MAX_PRUNES?.trim()) || DEFAULT_MAX_PRUNES;
  const candidateFiles = discoverCandidateFiles(process.env, maxFiles);

  if (candidateFiles.length === 0) {
    console.log("No matching test files found to audit.");

    return;
  }

  const repository = required(process.env, "GITHUB_REPOSITORY");

  const commitSha = process.env.GITHUB_SHA?.trim() || gitLines(["rev-parse", "HEAD"])[0] || "";

  if (!commitSha) throw new Error("Unable to determine commit SHA.");

  const promptTemplate = await readFile(
    process.env.TEST_PRUNER_PROMPT?.trim() || new URL("PROMPT.md", import.meta.url),
    "utf8",
  );

  const testCommand = process.env.TEST_PRUNER_TEST_COMMAND?.trim() || DEFAULT_TEST_COMMAND;
  const setupCommand = process.env.TEST_PRUNER_SETUP_COMMAND?.trim() || undefined;
  const fxVersion = process.env.FX_VERSION?.trim() || undefined;
  const gateway = selectGateway(process.env);

  const issuerKey = process.env.BEACHSIDE_BROKER_ISSUER_KEY?.trim();
  const brokerUrl = required(process.env, "BEACHSIDE_BROKER_URL");

  const broker = createCredentialBroker({
    url: brokerUrl,
    auth: issuerKey
      ? { apiKey: issuerKey }
      : githubActionsOidc({
          audience: required(process.env, "BEACHSIDE_BROKER_AUDIENCE"),
          env: {
            ACTIONS_ID_TOKEN_REQUEST_URL: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
          },
        }),
  });

  const integrations = [gateway.integration];
  const githubIntegration = process.env.TEST_PRUNER_GITHUB_INTEGRATION?.trim();

  if (githubIntegration) integrations.push(githubIntegration);

  const allowHostsRaw = process.env.TEST_PRUNER_NETWORK_ALLOW?.trim();

  const allowHosts = allowHostsRaw
    ? [
        new URL(brokerUrl).hostname,
        ...allowHostsRaw
          .split(",")
          .map((host) => host.trim())
          .filter(Boolean),
      ]
    : undefined;

  const interrupt = new AbortController();
  const stop = () => interrupt.abort();

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const signal = AbortSignal.any([
    interrupt.signal,
    AbortSignal.timeout(DEFAULT_LIFETIME_SECONDS * 1000),
  ]);

  const client = await connectBoxd(
    {
      apiKey: required(process.env, "BOXD_API_KEY"),
      org: required(process.env, "BOXD_ORG"),
      region: process.env.BOXD_REGION?.trim() || undefined,
      image: process.env.BOXD_IMAGE?.trim() || undefined,
      allowHosts,
      lifetimeSeconds: DEFAULT_LIFETIME_SECONDS,
    },
    signal,
  );

  try {
    const result = await client.sandboxes.with(
      {
        grant: broker.sandbox({
          integrations,
          ttlSeconds: DEFAULT_LIFETIME_SECONDS,
          label: "test-pruner",
        }),
        labels: { [LABEL_KEY]: process.env.GITHUB_RUN_ID?.trim() || "manual" },
      },
      (box) =>
        pruneTests(
          box,
          {
            repository,
            commitSha,
            candidateFiles,
            setupCommand,
            testCommand,
            promptTemplate,
            maxPrunes,
            fxVersion,
            gateway,
            debug: process.env.TEST_PRUNER_DEBUG?.trim() === "true",
          },
          signal,
        ),
      { signal, cleanupTimeoutMs: 60_000 },
    );

    if (!result.patch) {
      console.log(`Nothing pruned: ${result.report.summary}`);

      return;
    }

    const outDir = defaultOutDir(process.env);

    await mkdir(outDir, { recursive: true });

    const patchFile = join(outDir, "changes.patch");
    const bodyFile = join(outDir, "pr-body.md");

    await writeFile(patchFile, result.patch);
    await writeFile(bodyFile, formatPullRequestBody(result.report, testCommand));

    const githubOutput = process.env.GITHUB_OUTPUT?.trim();

    if (githubOutput) {
      await appendFile(
        githubOutput,
        `patch=${patchFile}\nbody_file=${bodyFile}\nremoved_count=${result.report.removed.length}\n`,
      );
    }

    console.log(
      `Pruned ${result.report.removed.length} test(s) across ${result.changedFiles.length} file(s). Patch saved to ${patchFile}.`,
    );
  } finally {
    await client.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? redact(error.message) : "Test pruner failed.");
    process.exitCode = 1;
  }
}
