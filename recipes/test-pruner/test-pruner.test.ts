import { expect, test } from "bun:test";
import { NonzeroExitError } from "beachside";
import type { ExecInput, ExecOutput } from "beachside";
import {
  defaultOutDir,
  discoverCandidateFiles,
  formatPullRequestBody,
  fxRunScript,
  installFxScript,
  parseReport,
  PATCH_PATH,
  PROMPT_PATH,
  pruneTests,
  renderPrompt,
  REPORT_PATH,
  selectCandidateTestFiles,
  validateChangedFiles,
  WORKDIR,
} from "./run";
import { redact, selectGateway, type Box } from "./shared";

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

  return { box, calls, files };
}

const signal = new AbortController().signal;

test("gateway selection supports kilo, openrouter, vercel, and custom integration IDs", () => {
  expect(selectGateway({})).toMatchObject({
    id: "kilo",
    integration: "kilo",
    mode: "openai",
  });
  expect(
    selectGateway({
      TEST_PRUNER_GATEWAY: "openrouter",
      TEST_PRUNER_MODEL: "anthropic/claude-sonnet-4",
    }),
  ).toMatchObject({
    id: "openrouter",
    mode: "openai",
    model: "anthropic/claude-sonnet-4",
  });
  expect(
    selectGateway({
      TEST_PRUNER_GATEWAY: "vercel",
      TEST_PRUNER_GATEWAY_INTEGRATION: "vercel-gateway",
    }),
  ).toMatchObject({
    id: "vercel",
    integration: "vercel-gateway",
    mode: "vercel",
    prefixes: ["VERCEL_GATEWAY", "AI_GATEWAY"],
  });
  expect(() => selectGateway({ TEST_PRUNER_GATEWAY: "unknown" })).toThrow(
    "kilo, openrouter or vercel",
  );
});

test("candidate test file selection deduplicates, filters non-tests, and caps count", () => {
  const picked = selectCandidateTestFiles(
    [
      "src/index.ts",
      "packages/sdk/src/client.test.ts",
      "packages/sdk/src/client.test.ts",
      "apps/web/__tests__/home.tsx",
      "packages/cli/src/run.spec.ts",
      "README.md",
    ],
    2,
  );

  expect(picked).toEqual(["packages/sdk/src/client.test.ts", "apps/web/__tests__/home.tsx"]);
});

test("prompt rendering fills all customizable placeholders", () => {
  const rendered = renderPrompt(
    "Files:\n{{TEST_FILES}}\nCmd: {{TEST_COMMAND}}\nMax: {{MAX_PRUNES}}\nOut: {{REPORT_PATH}}",
    {
      candidateFiles: ["a.test.ts", "b.spec.ts"],
      testCommand: "bun test packages/sdk",
      maxPrunes: 3,
      reportPath: REPORT_PATH,
    },
  );

  expect(rendered).toContain("- a.test.ts\n- b.spec.ts");
  expect(rendered).toContain("Cmd: bun test packages/sdk");
  expect(rendered).toContain("Max: 3");
  expect(rendered).toContain(`Out: ${REPORT_PATH}`);
});

test("installFxScript and fxRunScript respect pinned versions and gateway mode", () => {
  expect(installFxScript("0.0.10")).toContain("bash -s -- '0.0.10'");
  expect(installFxScript()).not.toContain("-s --");

  const openaiScript = fxRunScript(selectGateway({ TEST_PRUNER_GATEWAY: "openrouter" }));

  expect(openaiScript).toContain('export OPENAI_BASE_URL="$FX_BASE"');
  expect(openaiScript).toContain("fx ask --full-access --json --model");

  const vercelScript = fxRunScript(selectGateway({ TEST_PRUNER_GATEWAY: "vercel" }));

  expect(vercelScript).toContain('export AI_GATEWAY_API_KEY="$FX_KEY"');
});

test("pruneTests runs fx, re-verifies tests independently, and returns patch + report", async () => {
  const reportJson = JSON.stringify({
    summary: "Removed one tautological mock test.",
    testsPassed: true,
    removed: [
      {
        file: "packages/sdk/src/foo.test.ts",
        testName: "returns mocked value",
        category: "mock-mirror",
        reason: "Mocked helper to return 42 and only asserted 42.",
        coveredBy: "tautological",
      },
    ],
  });

  const samplePatch =
    "diff --git a/packages/sdk/src/foo.test.ts b/packages/sdk/src/foo.test.ts\n-old\n";

  const { box, calls, files } = fakeBox(
    [
      [
        (args) => args.some((a) => a.includes("git status --porcelain")),
        output(0, " M packages/sdk/src/foo.test.ts\n"),
      ],
      [(args) => args.some((a) => a.includes("fx ask")), output(0, '{"final_output":"done"}')],
    ],
    {
      [REPORT_PATH]: reportJson,
      [PATCH_PATH]: samplePatch,
    },
  );

  const result = await pruneTests(
    box,
    {
      repository: "beachside-compute/beachside",
      commitSha: "abc1234",
      candidateFiles: ["packages/sdk/src/foo.test.ts"],
      setupCommand: "bun install --frozen-lockfile",
      testCommand: "bun test packages/sdk",
      promptTemplate:
        "Audit {{TEST_FILES}} using {{TEST_COMMAND}} cap {{MAX_PRUNES}} -> {{REPORT_PATH}}",
      maxPrunes: 5,
      gateway: selectGateway({}),
    },
    signal,
  );

  expect(result.changedFiles).toEqual(["packages/sdk/src/foo.test.ts"]);
  expect(result.patch).toBe(samplePatch);
  expect(result.report.removed).toHaveLength(1);
  expect(new TextDecoder().decode(files.get(PROMPT_PATH))).toContain(
    "- packages/sdk/src/foo.test.ts",
  );

  // Confirm independent post-edit test verification ran in WORKDIR.
  const verifyCall = calls.find(
    (c) => c.cwd === WORKDIR && c.argv.some((arg) => arg === "bun test packages/sdk"),
  );

  expect(verifyCall).toBeDefined();
});

test("pruneTests returns null patch when fx makes no edits", async () => {
  const { box, calls } = fakeBox(
    [[(args) => args.some((a) => a.includes("git status --porcelain")), output(0, "")]],
    {
      [REPORT_PATH]: JSON.stringify({
        summary: "All tests look solid.",
        testsPassed: true,
        removed: [],
      }),
    },
  );

  const result = await pruneTests(
    box,
    {
      repository: "beachside-compute/beachside",
      commitSha: "abc1234",
      candidateFiles: ["packages/sdk/src/foo.test.ts"],
      testCommand: "bun test",
      promptTemplate: "Audit {{TEST_FILES}}",
      maxPrunes: 5,
      gateway: selectGateway({}),
    },
    signal,
  );

  expect(result.patch).toBeNull();
  expect(result.changedFiles).toEqual([]);
  // Should not waste time exporting a diff when nothing changed.
  expect(calls.some((c) => c.argv.some((arg) => arg.includes("git diff")))).toBe(false);
});

test("validateChangedFiles refuses edits outside the target test slice", () => {
  expect(() =>
    validateChangedFiles(["packages/sdk/src/client.ts"], ["packages/sdk/src/client.test.ts"]),
  ).toThrow("outside the allowed test slice");
});

test("parseReport validates structure and formatPullRequestBody renders a review table", () => {
  const report = parseReport(
    JSON.stringify({
      summary: "Dropped 1 duplicate test.",
      testsPassed: true,
      removed: [
        {
          file: "a.test.ts",
          testName: "dup | case",
          category: "duplicate",
          reason: "Same assertion as parameterized suite",
          coveredBy: "a.test.ts (table suite)",
        },
      ],
    }),
  );

  const body = formatPullRequestBody(report, "bun test");

  expect(body).toContain("Dropped 1 duplicate test.");
  expect(body).toContain("| `a.test.ts` | dup \\| case | `duplicate` |");
  expect(() =>
    parseReport('{"summary":"ok","testsPassed":true,"removed":[{"category":"bogus"}]}'),
  ).toThrow();
});

test("discoverCandidateFiles exits empty when no recent test files changed and defaultOutDir stays outside repo", () => {
  expect(discoverCandidateFiles({}, 8, () => ["README.md", "src/index.ts"])).toEqual([]);
  expect(
    discoverCandidateFiles({ TEST_PRUNER_FILES: "a.test.ts, b.spec.ts" }, 8, () => {
      throw new Error("should not call git when TEST_PRUNER_FILES is set");
    }),
  ).toEqual(["a.test.ts", "b.spec.ts"]);
  expect(defaultOutDir({ RUNNER_TEMP: "/tmp/runner" })).toBe("/tmp/runner/test-pruner");
});

test("redact masks broker, boxd, GitHub, and gateway tokens", () => {
  expect(redact("grant bsg_1234567890 boxd bxdm_abcdef123456 key sk-998877665544")).toBe(
    "grant bsg_[redacted] boxd bxdm_[redacted] key sk-[redacted]",
  );
});
