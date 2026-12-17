import { expect, test } from "bun:test";
import { NonzeroExitError } from "beachside";
import type { ExecInput, ExecOutput } from "beachside";
import {
  batchWithPi,
  cloneAndFetchScript,
  defaultOutDir,
  extractFingerprint,
  fingerprintPrs,
  formatPullRequestBody,
  installPiScript,
  parseReport,
  PATCH_PATH,
  renderPrompt,
  REPORT_PATH,
  selectCandidatePrs,
  validateReportAgainstCandidates,
  WORKDIR,
  type DependabotPr,
} from "./run";
import { BOX_LABELS, modelsScript, selectGateway, type Box } from "./shared";

function output(exitCode: number, stdout = "", stderr = ""): ExecOutput {
  return {
    exitCode,
    stdout: new TextEncoder().encode(stdout),
    stderr: new TextEncoder().encode(stderr),
    truncated: false,
    stdoutText: () => stdout,
    stderrText: () => stderr,
    stdoutPreview: () => ({ text: stdout, shortened: false }),
    stderrPreview: () => ({ text: stderr, shortened: false }),
  };
}

function argv(input: ExecInput | readonly string[]): readonly string[] {
  if (Array.isArray(input) || !("command" in input)) return input;

  return input.command.kind === "argv" ? input.command.argv : [input.command.script];
}

function fakeBox(
  rules: [(args: readonly string[], cwd?: string) => boolean, ExecOutput][],
  initialFiles: Record<string, string> = {},
) {
  const calls: { argv: readonly string[]; cwd?: string }[] = [];
  const files = new Map<string, Uint8Array>();

  for (const [path, text] of Object.entries(initialFiles)) {
    files.set(path, new TextEncoder().encode(text));
  }

  const box: Box = {
    async exec(input) {
      const args = argv(input);
      const cwd = Array.isArray(input) || !("command" in input) ? undefined : input.cwd;

      calls.push({ argv: args, cwd });

      const result = rules.find(([match]) => match(args, cwd))?.[1] ?? output(0);

      if (result.exitCode !== 0) throw new NonzeroExitError(result);

      return result;
    },
    async readFile(path) {
      const content = files.get(path);

      if (!content) throw new Error(`Missing file: ${path}`);

      return content;
    },
    async writeFile(path, content) {
      files.set(path, content instanceof Uint8Array ? content : new TextEncoder().encode(content));
    },
  };

  return { box, calls };
}

const signal = new AbortController().signal;

const samplePrs: DependabotPr[] = [
  {
    number: 105,
    title: "Bump zod from 4.6.5 to 4.6.6",
    headRefName: "dependabot/npm_and_yarn/zod-4.6.6",
    headRefOid: "aaaa1111bbbb2222",
    baseRefName: "main",
    isDraft: false,
    labels: ["dependencies"],
  },
  {
    number: 102,
    title: "Bump astro from 7.4.13 to 7.4.14",
    headRefName: "dependabot/npm_and_yarn/astro-7.4.14",
    headRefOid: "cccc3333dddd4444",
    baseRefName: "main",
    isDraft: false,
    labels: ["dependencies"],
  },
  {
    number: 103,
    title: "Bump major-lib from 1.0.0 to 2.0.0",
    headRefName: "dependabot/npm_and_yarn/major-lib-2.0.0",
    headRefOid: "eeee5555ffff6666",
    baseRefName: "main",
    isDraft: true,
    labels: ["dependencies"],
  },
  {
    number: 104,
    title: "Bump hold-me from 1.0.0 to 1.1.0",
    headRefName: "dependabot/npm_and_yarn/hold-me-1.1.0",
    headRefOid: "7777888899990000",
    baseRefName: "main",
    isDraft: false,
    labels: ["dependencies", "do-not-batch"],
  },
];

test("Upstash Box labels stay within the 20-character key:value limit", () => {
  const entries = Object.entries(BOX_LABELS);

  expect(entries.length).toBeLessThanOrEqual(4);

  for (const [key, value] of entries) {
    expect(`${key}:${value}`.length).toBeLessThanOrEqual(20);
    expect(key.startsWith("bs")).toBe(false);
  }
});

test("selectCandidatePrs drops drafts and ignored labels, and sorts oldest-first", () => {
  const picked = selectCandidatePrs(samplePrs, {
    baseBranch: "main",
    ignoreLabel: "do-not-batch",
    maxPrs: 10,
  });

  expect(picked.map((pr) => pr.number)).toEqual([102, 105]);
  expect(fingerprintPrs(picked)).toBe("102@cccc3333dddd,105@aaaa1111bbbb");
});

test("formatPullRequestBody includes Closes lines, excluded reasons, and fingerprint marker", () => {
  const report = parseReport(
    JSON.stringify({
      summary: "Merged 1 of 2 Dependabot PRs.",
      included: [
        {
          number: 102,
          title: "Bump astro from 7.4.13 to 7.4.14",
          headSha: "cccc3333dddd",
          notes: "Merged cleanly",
        },
      ],
      excluded: [
        {
          number: 105,
          title: "Bump zod from 4.6.5 to 4.6.6",
          headSha: "aaaa1111bbbb",
          reason: "Typecheck failed in schema.ts",
        },
      ],
    }),
  );

  const fingerprint = "102@cccc3333dddd,105@aaaa1111bbbb";
  const body = formatPullRequestBody(report, fingerprint, "bun test");

  expect(body).toContain("Closes #102");
  expect(body).not.toContain("Closes #105");
  expect(body).toContain("Typecheck failed in schema.ts");
  expect(extractFingerprint(body)).toBe(fingerprint);
});

test("batchWithPi installs Pi, fetches PR refs, runs Pi, and independently verifies tests", async () => {
  const reportJson = JSON.stringify({
    summary: "Batched two dependency bumps.",
    included: [
      {
        number: 102,
        title: "Bump astro from 7.4.13 to 7.4.14",
        headSha: "cccc3333dddd",
        notes: "Merged cleanly",
      },
      {
        number: 105,
        title: "Bump zod from 4.6.5 to 4.6.6",
        headSha: "aaaa1111bbbb",
        notes: "Regenerated bun.lock",
      },
    ],
    excluded: [],
  });

  const patchText = "diff --git a/package.json b/package.json\n+updated\n";

  const { box, calls } = fakeBox(
    [[(args) => args.some((a) => a === "git rev-parse HEAD"), output(0, "base0000\n")]],
    {
      [REPORT_PATH]: reportJson,
      [PATCH_PATH]: patchText,
    },
  );

  const candidates = selectCandidatePrs(samplePrs, {
    baseBranch: "main",
    ignoreLabel: "do-not-batch",
    maxPrs: 10,
  });

  const result = await batchWithPi(
    box,
    {
      repository: "beachside-compute/beachside",
      baseBranch: "main",
      prs: candidates,
      setupCommand: "bun install",
      testCommand: "bun test",
      promptTemplate:
        "PRs:\n{{PRS}}\nSetup: {{SETUP_COMMAND}}\nTest: {{TEST_COMMAND}}\nOut: {{REPORT_PATH}}",
      gateway: selectGateway({ DEPENDABOT_BATCH_GATEWAY: "openrouter" }),
    },
    signal,
  );

  expect(result.patch).toBe(patchText);
  expect(result.report.included).toHaveLength(2);
  expect(calls.some((c) => c.argv.some((a) => a.includes("pull/102/head:pr-102")))).toBe(true);
  expect(
    calls.some((c) => c.argv.some((a) => a.includes("git merge-base --is-ancestor pr-102 HEAD"))),
  ).toBe(true);
  expect(
    calls.some((c) => c.argv.some((a) => a.includes("git add -A && git diff --cached --binary"))),
  ).toBe(true);
  expect(calls.some((c) => c.cwd === WORKDIR && c.argv.includes("bun test"))).toBe(true);
});

test("batchWithPi returns null patch when every candidate PR was excluded", async () => {
  const { box, calls } = fakeBox(
    [[(args) => args.some((a) => a === "git rev-parse HEAD"), output(0, "base0000\n")]],
    {
      [REPORT_PATH]: JSON.stringify({
        summary: "Both PRs broke tests.",
        included: [],
        excluded: [
          {
            number: 102,
            title: "Bump astro",
            headSha: "cccc3333dddd",
            reason: "Build error",
          },
        ],
      }),
    },
  );

  const result = await batchWithPi(
    box,
    {
      repository: "beachside-compute/beachside",
      baseBranch: "main",
      prs: [samplePrs[1]],
      setupCommand: "bun install",
      testCommand: "bun test",
      promptTemplate: "{{PRS}}",
      gateway: selectGateway({}),
    },
    signal,
  );

  expect(result.patch).toBeNull();
  expect(calls.some((c) => c.argv.some((a) => a.includes("git diff")))).toBe(false);
});

test("validateReportAgainstCandidates rejects unknown PR numbers and defaultOutDir stays outside repo", () => {
  const candidates = selectCandidatePrs(samplePrs, {
    baseBranch: "main",
    ignoreLabel: "do-not-batch",
    maxPrs: 10,
  });

  expect(() =>
    validateReportAgainstCandidates(
      {
        summary: "Hallucinated PR",
        included: [{ number: 999, title: "Unrelated PR", headSha: "deadbeef", notes: "bad" }],
        excluded: [],
      },
      candidates,
    ),
  ).toThrow("unknown PR #999");

  expect(defaultOutDir({ RUNNER_TEMP: "/tmp/runner" })).toBe("/tmp/runner/dependabot-batch");
});

test("helpers generate valid scripts and prompt text", () => {
  expect(installPiScript("1.8.0")).toContain("@earendil-works/pi-coding-agent@1.8.0");
  expect(cloneAndFetchScript("org/repo", "main", [samplePrs[1]])).toContain("pull/102/head:pr-102");
  expect(modelsScript(selectGateway({}))).toContain('process.env[p + "_BASE_URL"]');
  expect(
    renderPrompt("{{PRS}} | {{SETUP_COMMAND}} | {{TEST_COMMAND}}", {
      prs: [samplePrs[1]],
      setupCommand: "bun install",
      testCommand: "bun test",
      reportPath: REPORT_PATH,
    }),
  ).toContain("PR #102");
});
