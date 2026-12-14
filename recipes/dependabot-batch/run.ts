import { createCredentialBroker, githubActionsOidc } from "@beachside/credential-client";
import { spawnSync } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  BOX_LABELS,
  connectUpstash,
  DEFAULT_LIFETIME_SECONDS,
  modelsScript,
  PI_BIN,
  PI_CONFIG_PATH,
  PI_VERSION,
  redact,
  required,
  run,
  selectGateway,
  sh,
  TOOLS_DIR,
  type Box,
  type SelectedGateway,
} from "./shared";

export const WORKDIR = "/workspace/home/repo";

export const REPORT_PATH = "/tmp/dependabot-batch-report.json";

export const PATCH_PATH = "/tmp/dependabot-batch.patch";

export const DEFAULT_BRANCH = "janitor/dependabot-batch";

export const DEFAULT_MIN_PRS = 2;

export const DEFAULT_MAX_PRS = 10;

export const DEFAULT_SETUP_COMMAND = "npm install";

export const DEFAULT_TEST_COMMAND = "npm test";

export interface DependabotPr {
  number: number;
  title: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  labels: string[];
}

export interface IncludedPr {
  number: number;
  title: string;
  headSha: string;
  notes: string;
}

export interface ExcludedPr {
  number: number;
  title: string;
  headSha: string;
  reason: string;
}

export interface BatchReport {
  summary: string;
  included: IncludedPr[];
  excluded: ExcludedPr[];
}

export interface BatchOptions {
  repository: string;
  baseBranch: string;
  prs: DependabotPr[];
  setupCommand: string;
  testCommand: string;
  promptTemplate: string;
  piVersion?: string;
  gateway: SelectedGateway;
  debug?: boolean;
}

export interface BatchResult {
  patch: string | null;
  report: BatchReport;
}

/** Filter out draft PRs, ignored labels, and wrong base branches, then sort oldest-first. */
export function selectCandidatePrs(
  prs: readonly DependabotPr[],
  options: { baseBranch: string; ignoreLabel?: string; maxPrs: number },
): DependabotPr[] {
  const filtered: DependabotPr[] = [];

  for (const pr of prs) {
    if (pr.isDraft) continue;

    if (pr.baseRefName !== options.baseBranch) continue;

    if (options.ignoreLabel && pr.labels.includes(options.ignoreLabel)) continue;

    filtered.push(pr);
  }

  filtered.sort((a, b) => a.number - b.number);

  return filtered.slice(0, options.maxPrs);
}

/** Stable fingerprint of candidate PR numbers and head SHAs for idempotent daily runs. */
export function fingerprintPrs(prs: readonly DependabotPr[]): string {
  const sorted = [...prs].sort((a, b) => a.number - b.number);

  return sorted.map((pr) => `${pr.number}@${pr.headRefOid.slice(0, 12)}`).join(",");
}

export function extractFingerprint(prBody: string): string | null {
  const match = prBody.match(/<!--\s*dependabot-batch:\s*([A-Za-z0-9@,_.-]+)\s*-->/);

  return match?.[1] ?? null;
}

export function renderPrompt(
  template: string,
  values: {
    prs: readonly DependabotPr[];
    setupCommand: string;
    testCommand: string;
    reportPath: string;
  },
): string {
  const list = values.prs
    .map(
      (pr) =>
        `- PR #${pr.number} (branch \`pr-${pr.number}\`, head \`${pr.headRefOid.slice(0, 12)}\`): ${pr.title}`,
    )
    .join("\n");

  return template
    .replaceAll("{{PRS}}", list)
    .replaceAll("{{SETUP_COMMAND}}", values.setupCommand)
    .replaceAll("{{TEST_COMMAND}}", values.testCommand)
    .replaceAll("{{REPORT_PATH}}", values.reportPath);
}

/** Upstash Box boots on Debian `node`, so Pi installs directly with npm into TOOLS_DIR. */
export function installPiScript(version: string = PI_VERSION): string {
  return [
    "set -eu",
    `if [ ! -x ${shellQuote(PI_BIN)} ]; then`,
    `  mkdir -p ${shellQuote(TOOLS_DIR)}`,
    `  npm install --global --prefix ${shellQuote(TOOLS_DIR)} --ignore-scripts --no-fund --no-audit ${shellQuote(`@earendil-works/pi-coding-agent@${version}`)} >/dev/null`,
    "fi",
    `${shellQuote(PI_BIN)} --version`,
  ].join("\n");
}

export function cloneAndFetchScript(
  repository: string,
  baseBranch: string,
  prs: readonly DependabotPr[],
): string {
  const url = `https://github.com/${repository}.git`;

  const lines = [
    "set -eu",
    `rm -rf ${shellQuote(WORKDIR)}`,
    `git clone --depth=50 --branch ${shellQuote(baseBranch)} ${shellQuote(url)} ${shellQuote(WORKDIR)}`,
    `cd ${shellQuote(WORKDIR)}`,
    'git config user.name "beachside-dependabot-batch[bot]"',
    'git config user.email "dependabot-batch@users.noreply.github.com"',
    "git checkout -b batch-work",
  ];

  for (const pr of prs) {
    lines.push(`git fetch --depth=50 origin pull/${pr.number}/head:pr-${pr.number}`);
  }

  return lines.join("\n");
}

export function piArgv(prompt: string, model: string): string[] {
  return [
    "/bin/sh",
    "-c",
    'exec "$@" </dev/null',
    "pi",
    PI_BIN,
    "--print",
    "--no-session",
    "--model",
    model,
    "--tools",
    "read,edit,write,bash,grep,find,ls",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    prompt,
  ];
}

const nonEmptyTrimmed = z.string().trim().min(1);

const includedPrSchema = z.object({
  number: z.number().int().positive(),
  title: nonEmptyTrimmed,
  headSha: nonEmptyTrimmed,
  notes: z
    .string()
    .optional()
    .transform((value) => value?.trim() || "Merged cleanly"),
});

const excludedPrSchema = z.object({
  number: z.number().int().positive(),
  title: nonEmptyTrimmed,
  headSha: z.string().trim().default(""),
  reason: nonEmptyTrimmed,
});

const batchReportSchema = z.object({
  summary: nonEmptyTrimmed,
  included: z.array(includedPrSchema),
  excluded: z.array(excludedPrSchema),
});

/** Validate the structured JSON report written by Pi. */
export function parseReport(raw: string): BatchReport {
  return batchReportSchema.parse(JSON.parse(raw));
}

/** Reject any PR number that was not in the candidate set so `Closes #N` can never close an unrelated PR. */
export function validateReportAgainstCandidates(
  report: BatchReport,
  candidates: readonly DependabotPr[],
): void {
  const allowed = new Set(candidates.map((pr) => pr.number));
  const seenIncluded = new Set<number>();

  for (const pr of report.included) {
    if (!allowed.has(pr.number)) throw new Error(`Batch report included unknown PR #${pr.number}.`);

    if (seenIncluded.has(pr.number))
      throw new Error(`Batch report listed PR #${pr.number} twice in included.`);

    seenIncluded.add(pr.number);
  }

  for (const pr of report.excluded) {
    if (!allowed.has(pr.number)) throw new Error(`Batch report excluded unknown PR #${pr.number}.`);

    if (seenIncluded.has(pr.number))
      throw new Error(`Batch report listed PR #${pr.number} as both included and excluded.`);
  }
}

export function defaultOutDir(env: Record<string, string | undefined>): string {
  return (
    env.DEPENDABOT_BATCH_OUT_DIR?.trim() ||
    join(env.RUNNER_TEMP?.trim() || tmpdir(), "dependabot-batch")
  );
}

export function formatPullRequestBody(
  report: BatchReport,
  fingerprint: string,
  testCommand: string,
): string {
  const lines = [
    "Daily batched Dependabot updates assembled by [Pi](https://github.com/earendil-works/pi) inside an [Upstash Box](https://beachside.run/docs/providers/upstash-box/) sandbox.",
    "",
    report.summary,
    "",
    `Verified after merging with \`${testCommand}\` (exit 0).`,
  ];

  if (report.included.length > 0) {
    lines.push(
      "",
      "### Included pull requests",
      "",
      "| PR | Title | Notes |",
      "| --- | --- | --- |",
    );

    for (const pr of report.included) {
      lines.push(`| #${pr.number} | ${escapeCell(pr.title)} | ${escapeCell(pr.notes)} |`);
    }

    lines.push("");

    for (const pr of report.included) {
      lines.push(`Closes #${pr.number}`);
    }
  }

  if (report.excluded.length > 0) {
    lines.push(
      "",
      "### Excluded pull requests (kept open)",
      "",
      "| PR | Title | Reason |",
      "| --- | --- | --- |",
    );

    for (const pr of report.excluded) {
      lines.push(`| #${pr.number} | ${escapeCell(pr.title)} | ${escapeCell(pr.reason)} |`);
    }
  }

  lines.push(
    "",
    "_To customize merge rules, edit `recipes/dependabot-batch/PROMPT.md` or set `DEPENDABOT_BATCH_PROMPT`._",
    "",
    `<!-- dependabot-batch: ${fingerprint} -->`,
  );

  return `${lines.join("\n")}\n`;
}

/**
 * Run Pi inside an Upstash Box sandbox to merge candidate Dependabot PRs, resolve conflicts,
 * bisect out breaking bumps, independently re-verify the test suite, and return a clean patch.
 */
export async function batchWithPi(
  box: Box,
  options: BatchOptions,
  signal: AbortSignal,
): Promise<BatchResult> {
  await sh(box, installPiScript(options.piVersion), "Installing Pi", signal);
  await sh(box, `node -e "$SCRIPT"`, "Configuring Pi", signal, {
    env: { SCRIPT: modelsScript(options.gateway, PI_CONFIG_PATH) },
  });
  await sh(
    box,
    cloneAndFetchScript(options.repository, options.baseBranch, options.prs),
    "Cloning repository and fetching Dependabot PRs",
    signal,
  );

  const baseShaResult = await sh(box, "git rev-parse HEAD", "Reading base commit", signal, {
    cwd: WORKDIR,
  });

  const baseSha = baseShaResult.stdoutText({ full: true }).trim();

  const prompt = renderPrompt(options.promptTemplate, {
    prs: options.prs,
    setupCommand: options.setupCommand,
    testCommand: options.testCommand,
    reportPath: REPORT_PATH,
  });

  console.log(
    `Batching ${options.prs.length} Dependabot PR(s) with Pi (${options.gateway.model} via ${options.gateway.name}).`,
  );

  const piResult = await run(
    box,
    {
      command: {
        kind: "argv",
        argv: piArgv(prompt, `${options.gateway.id}/${options.gateway.model}`),
      },
      cwd: WORKDIR,
      env: { PI_TELEMETRY: "0" },
      deadlineSeconds: 1_200,
      maxOutputBytes: 262_144,
    },
    signal,
  );

  if (options.debug) process.stdout.write(redact(piResult.stdoutText({ full: true })));
  else
    console.log(
      `Pi exited with ${piResult.exitCode} after printing ${piResult.stdout.length} bytes.`,
    );

  if (piResult.exitCode !== 0) {
    const stderr = redact(piResult.stderrText({ full: true }));

    process.stderr.write(
      `${(options.debug ? stderr : stderr.split("\n").slice(-20).join("\n")).trim()}\n`,
    );
    throw new Error(`Pi exited with ${piResult.exitCode}.`);
  }

  const reportBytes = await box.readFile(REPORT_PATH, { signal });
  const report = parseReport(new TextDecoder().decode(reportBytes));

  validateReportAgainstCandidates(report, options.prs);

  if (report.included.length === 0) {
    return { patch: null, report };
  }

  // Verify every PR claimed as included is actually merged into HEAD.
  for (const pr of report.included) {
    await sh(
      box,
      `git merge-base --is-ancestor pr-${pr.number} HEAD`,
      `Verifying PR #${pr.number} is merged`,
      signal,
      { cwd: WORKDIR },
    );
  }

  // Independently re-run setup and tests outside Pi before accepting the batch diff.
  await sh(box, options.setupCommand, "Verifying dependency install", signal, {
    cwd: WORKDIR,
    deadlineSeconds: 600,
  });
  await sh(box, options.testCommand, "Verifying test suite after batching", signal, {
    cwd: WORKDIR,
    deadlineSeconds: 600,
  });

  // Stage any uncommitted lockfile or minimal compatibility fixes so the exported patch matches
  // the exact tree that setup + tests just verified.
  await sh(
    box,
    `git add -A && git diff --cached --binary ${shellQuote(baseSha)} > ${shellQuote(PATCH_PATH)}`,
    "Exporting batch patch",
    signal,
    { cwd: WORKDIR },
  );

  const patchBytes = await box.readFile(PATCH_PATH, { signal });
  const patch = new TextDecoder().decode(patchBytes);

  return { patch: patch.trim() ? patch : null, report };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function ghJson(args: string[]): string {
  const result = spawnSync("gh", args, { encoding: "utf8" });

  if (result.status !== 0) throw new Error(`gh ${args.join(" ")} failed: ${result.stderr}`);

  return result.stdout.trim();
}

const ghDependabotPrListSchema = z.array(
  z.object({
    number: z.number().int().positive(),
    title: z.string(),
    headRefName: z.string(),
    headRefOid: z.string(),
    baseRefName: z.string(),
    isDraft: z.boolean().optional().default(false),
    labels: z
      .array(z.object({ name: z.string() }))
      .optional()
      .default([]),
  }),
);

const ghPrBodyListSchema = z.array(z.object({ body: z.string().optional() }));

function listOpenDependabotPrs(repository: string): DependabotPr[] {
  const raw = ghJson([
    "pr",
    "list",
    "--repo",
    repository,
    "--state",
    "open",
    "--author",
    "app/dependabot",
    "--limit",
    "50",
    "--json",
    "number,title,headRefName,headRefOid,baseRefName,isDraft,labels",
  ]);

  const parsed = ghDependabotPrListSchema.parse(JSON.parse(raw || "[]"));

  return parsed.map((item) => ({
    number: item.number,
    title: item.title,
    headRefName: item.headRefName,
    headRefOid: item.headRefOid,
    baseRefName: item.baseRefName,
    isDraft: item.isDraft,
    labels: item.labels.map((label) => label.name),
  }));
}

function existingBatchFingerprint(repository: string, branch: string): string | null {
  const raw = ghJson([
    "pr",
    "list",
    "--repo",
    repository,
    "--state",
    "open",
    "--head",
    branch,
    "--limit",
    "1",
    "--json",
    "body",
  ]);

  const parsed = ghPrBodyListSchema.parse(JSON.parse(raw || "[]"));
  const body = parsed[0]?.body;

  return body ? extractFingerprint(body) : null;
}

async function main() {
  const repository = required(process.env, "GITHUB_REPOSITORY");
  const baseBranch = process.env.DEPENDABOT_BATCH_BASE_BRANCH?.trim() || "main";
  const batchBranch = process.env.DEPENDABOT_BATCH_BRANCH?.trim() || DEFAULT_BRANCH;
  const minPrs = Number(process.env.DEPENDABOT_BATCH_MIN_PRS?.trim()) || DEFAULT_MIN_PRS;
  const maxPrs = Number(process.env.DEPENDABOT_BATCH_MAX_PRS?.trim()) || DEFAULT_MAX_PRS;
  const ignoreLabel = process.env.DEPENDABOT_BATCH_IGNORE_LABEL?.trim() || undefined;

  const openPrs = listOpenDependabotPrs(repository);
  const candidates = selectCandidatePrs(openPrs, { baseBranch, ignoreLabel, maxPrs });

  if (candidates.length < minPrs) {
    console.log(
      `Found ${candidates.length} open Dependabot PR(s) targeting ${baseBranch}; need at least ${minPrs} to batch.`,
    );

    return;
  }

  const fingerprint = fingerprintPrs(candidates);
  const existing = existingBatchFingerprint(repository, batchBranch);

  if (existing === fingerprint) {
    console.log(
      `Batch PR on ${batchBranch} already matches current Dependabot PRs (${fingerprint}).`,
    );

    return;
  }

  const promptTemplate = await readFile(
    process.env.DEPENDABOT_BATCH_PROMPT?.trim() || new URL("PROMPT.md", import.meta.url),
    "utf8",
  );

  const setupCommand = process.env.DEPENDABOT_BATCH_SETUP_COMMAND?.trim() || DEFAULT_SETUP_COMMAND;
  const testCommand = process.env.DEPENDABOT_BATCH_TEST_COMMAND?.trim() || DEFAULT_TEST_COMMAND;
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
  const githubIntegration = process.env.DEPENDABOT_BATCH_GITHUB_INTEGRATION?.trim();

  if (githubIntegration) integrations.push(githubIntegration);

  const allowHostsRaw = process.env.DEPENDABOT_BATCH_NETWORK_ALLOW?.trim();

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

  const client = await connectUpstash(
    {
      apiKey: required(process.env, "UPSTASH_BOX_API_KEY"),
      lifetimeSeconds: DEFAULT_LIFETIME_SECONDS,
      allowHosts,
    },
    signal,
  );

  try {
    const result = await client.sandboxes.with(
      {
        grant: broker.sandbox({
          integrations,
          ttlSeconds: DEFAULT_LIFETIME_SECONDS,
          label: "dep-batch",
        }),
        labels: BOX_LABELS,
      },
      (box) =>
        batchWithPi(
          box,
          {
            repository,
            baseBranch,
            prs: candidates,
            setupCommand,
            testCommand,
            promptTemplate,
            piVersion: process.env.DEPENDABOT_BATCH_PI_VERSION?.trim() || undefined,
            gateway,
            debug: process.env.DEPENDABOT_BATCH_DEBUG?.trim() === "true",
          },
          signal,
        ),
      { signal, cleanupTimeoutMs: 60_000 },
    );

    if (!result.patch) {
      console.log(`No Dependabot PRs could be batched cleanly: ${result.report.summary}`);

      return;
    }

    const outDir = defaultOutDir(process.env);

    await mkdir(outDir, { recursive: true });

    const patchFile = join(outDir, "changes.patch");
    const bodyFile = join(outDir, "pr-body.md");
    const title = `chore(deps): batch ${result.report.included.length} Dependabot updates`;

    await writeFile(patchFile, result.patch);
    await writeFile(bodyFile, formatPullRequestBody(result.report, fingerprint, testCommand));

    const githubOutput = process.env.GITHUB_OUTPUT?.trim();

    if (githubOutput) {
      await appendFile(
        githubOutput,
        `patch=${patchFile}\nbody_file=${bodyFile}\ntitle=${title}\nincluded_count=${result.report.included.length}\nbranch=${batchBranch}\n`,
      );
    }

    console.log(
      `Batched ${result.report.included.length} PR(s) (${result.report.excluded.length} excluded). Patch saved to ${patchFile}.`,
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
    console.error(error instanceof Error ? redact(error.message) : "Dependabot batch failed.");
    process.exitCode = 1;
  }
}
