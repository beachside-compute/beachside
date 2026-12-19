import { expect, test } from "bun:test";
import { mkdtempDisposableSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const workflow = z.object({
  on: z.record(z.string(), z.unknown()),
  permissions: z.record(z.string(), z.string()),
  jobs: z.record(
    z.string(),
    z.object({
      if: z.string(),
      steps: z.tuple([
        z.object({ uses: z.string().optional(), run: z.string().optional() }),
        z.object({ env: z.record(z.string(), z.string()), run: z.string() }),
      ]),
    }),
  ),
});

for (const [name, modelKey] of [
  ["pi-review", "OPENROUTER_API_KEY"],
  ["issue-triager", "OPENROUTER_API_KEY"],
  ["code-gardener", "AI_GATEWAY_API_KEY"],
]) {
  const triage = name === "issue-triager";

  test.skipIf(process.platform === "win32" || (triage && !process.env.CI && !Bun.which("jq")))(
    `${name} passes the job token and model key to one sandbox`,
    async () => {
      const file = Bun.file(new URL(`./recipes/${name}.yml`, import.meta.url));
      const { on, jobs, permissions } = workflow.parse(Bun.YAML.parse(await file.text()));
      const [job] = Object.values(jobs);
      const [setup, step] = job.steps;
      expect(Object.keys(jobs)).toHaveLength(1);
      expect(step.env.GH_TOKEN).toBe("${{ github.token }}");

      if (!triage) expect(job.if).toContain("github.event.repository.default_branch");

      if (name === "pi-review") {
        expect(Object.keys(on)).toEqual(["pull_request_target"]);
        expect(job.if).toContain(
          "github.event.pull_request.head.repo.full_name == github.repository",
        );
      } else if (triage) {
        expect(on).toEqual({ issues: { types: ["labeled"] } });
        expect(job.if).toBe(
          "github.event.label.name == 'research' && github.event.issue.state == 'open'",
        );
        expect(permissions).toEqual({ contents: "read", issues: "write" });
        expect(step.env.ISSUE_NUMBER).toBe("${{ github.event.issue.number }}");
      } else {
        expect(on.schedule).toHaveLength(1);
        expect(on).toHaveProperty("workflow_dispatch");
      }

      // Capture the CLI arguments without installing software or contacting a provider.
      expect(setup.uses).toMatch(
        /^beachside-compute\/beachside\/actions\/setup-beachside@[0-9a-f]{40}$/,
      );
      const script = `beachside() { printf '%s\\0' "$@"; }\n${step.run}`;
      using dir = mkdtempDisposableSync(join(tmpdir(), "beachside-recipe-"));
      const report = { title: "Check $HOME", body: "Two lines\n`print(2)`" };
      const event = join(dir.path, "event.json");

      if (triage) writeFileSync(event, JSON.stringify({ issue: { ...report, number: 42 } }));

      const run = (key: string) =>
        Bun.spawnSync(["/bin/bash", "-ec", script], {
          cwd: dir.path,
          env: {
            PATH: triage ? process.env.PATH : "",
            RUNNER_TEMP: dir.path,
            GITHUB_EVENT_PATH: event,
            FREESTYLE_API_KEY: "provider-fixture",
            [modelKey]: key,
          },
        });

      const missing = run("");
      expect(missing.exitCode).not.toBe(0);
      expect(missing.stdout.length).toBe(0);

      const result = run("model-fixture");
      expect(result.exitCode).toBe(0);
      const args = result.stdout.toString().split("\0").slice(0, -1);
      expect(args.filter((arg) => arg === "run")).toHaveLength(1);
      expect(args).toContain("--setup-cmd");
      expect(args.slice(-4, -1)).toEqual(["--", "bash", "-euc"]);
      const forwarded = args.filter((_, i) => args[i - 1] === "--env");
      expect(forwarded).toEqual(expect.arrayContaining(["GH_TOKEN", modelKey, "TASK"]));
      expect(forwarded).not.toContain("FREESTYLE_API_KEY");
      expect(args.join(" ")).not.toContain("-fixture");

      if (triage) {
        expect(forwarded).toContain("ISSUE_NUMBER");
        const folder = args[args.indexOf("--push") + 1];
        expect(folder.startsWith(join(dir.path, "issue."))).toBe(true);
        expect(readdirSync(folder)).toEqual(["issue.json"]);
        expect(JSON.parse(readFileSync(join(folder, "issue.json"), "utf8"))).toEqual(report);
        expect(args.at(-1)).toContain('--append-system-prompt "$TASK" < ../issue.json');
        expect(args.at(-1)).toContain("--tools read,grep,ls ");
        expect(args.at(-1)).toContain(
          'gh issue comment "$ISSUE_NUMBER" --repo "$GITHUB_REPOSITORY" --body-file',
        );
      }

      for (const command of [args[args.indexOf("--setup-cmd") + 1], args.at(-1)!]) {
        expect(Bun.spawnSync(["/bin/bash", "-nc", command]).exitCode).toBe(0);
      }
    },
  );
}

test.skipIf(process.platform === "win32" || (!process.env.CI && !Bun.which("jq")))(
  "Cloud review sends the PR body on stdin and grants GitHub and model access only for the run",
  async () => {
    const file = Bun.file(new URL("./recipes/pr-review.yml", import.meta.url));
    const { on, jobs, permissions } = workflow.parse(Bun.YAML.parse(await file.text()));
    expect(on).toEqual({ pull_request_target: { types: ["opened", "ready_for_review"] } });
    expect(permissions).toEqual({ contents: "read", "id-token": "write" });
    const [install, step] = jobs.review.steps;
    expect(install.run).toContain("@beachside/cli@latest");
    expect(install.run).toContain("freestyle@latest");
    expect(step.env.BEACHSIDE_CLOUD).toBe("1");
    expect(step.env.BEACHSIDE_PROVIDER).toBe("freestyle");

    using dir = mkdtempDisposableSync(join(tmpdir(), "beachside-cloud-recipe-"));
    const body = "Two lines\n`echo $FREESTYLE_API_KEY`";
    writeFileSync(join(dir.path, "event.json"), JSON.stringify({ pull_request: { body } }));

    const script = `
      npm() { test "$1" = view && echo "$2"; }
      beachside() { cat > prompt; printf '%s\\0' "$@"; }
      ${step.run}`;

    const result = Bun.spawnSync(["/bin/bash", "-eo", "pipefail", "-c", script], {
      cwd: dir.path,
      env: {
        ...step.env,
        PATH: process.env.PATH,
        GITHUB_EVENT_PATH: "event.json",
        FREESTYLE_API_KEY: "provider-fixture",
        GITHUB_CONNECTION: "github-review",
        GATEWAY: "openrouter",
      },
    });

    expect(result.exitCode).toBe(0);
    const args = result.stdout.toString().split("\0").slice(0, -1);
    expect(args[0]).toBe("run");
    expect(args).toEqual(expect.arrayContaining(["--trace", "--cache", "--stdin"]));
    expect(args[args.indexOf("--broker") + 1]).toBe("cloud");
    expect(args.filter((_, i) => args[i - 1] === "--grant")).toEqual([
      "github-review",
      "openrouter=MODEL_BASE_URL,MODEL_API_KEY",
    ]);
    expect(args.filter((_, i) => args[i - 1] === "--env")).toEqual([
      "GITHUB_REPOSITORY",
      "HEAD_SHA",
      "MODEL",
      "TASK",
    ]);
    const setup = args.filter((_, i) => args[i - 1] === "--setup-cmd");
    expect(setup[1]).toContain("@earendil-works/pi-coding-agent@latest @beachside/pi-otel@latest");
    expect(args.at(-1)).toContain('--append-system-prompt "$TASK"');
    expect(args.join(" ")).not.toContain("provider-fixture");
    expect(readFileSync(join(dir.path, "prompt"), "utf8")).toBe(
      `Review this PR.\nPR body\n${body}\n`,
    );

    for (const command of [...setup, args.at(-1)!]) {
      expect(Bun.spawnSync(["/bin/bash", "-nc", command]).exitCode).toBe(0);
    }
  },
);

test("Beachside runs the SDK recipe from the trusted branch with OIDC", async () => {
  const file = Bun.file(new URL("../.github/workflows/pr-review.yml", import.meta.url));
  const step = z.looseObject({ run: z.string().optional() });
  const review = z.object({ if: z.string(), steps: z.array(step) });

  const { on, jobs, permissions } = workflow
    .extend({ jobs: z.object({ review }) })
    .parse(Bun.YAML.parse(await file.text()));

  expect(on).toEqual({ pull_request_target: { types: ["opened", "ready_for_review"] } });
  expect(permissions).toEqual({ contents: "read", "id-token": "write" });
  expect(jobs.review.if).toContain(
    "github.event.pull_request.head.repo.full_name == github.repository",
  );
  expect(jobs.review.if).toContain("github.event.repository.default_branch");
  expect(jobs.review.if).toContain("github.event.pull_request.author_association");
  expect(jobs.review.steps[0]).toEqual({
    uses: "actions/checkout@main",
    with: {
      "persist-credentials": false,
      "sparse-checkout": "examples/recipes/review.ts",
      "sparse-checkout-cone-mode": false,
    },
  });
  expect(jobs.review.steps.map((step) => step.run)).toContain(
    'bun "$RUNNER_TEMP/reviewer/review.ts"',
  );
  expect(jobs.review.steps.at(-1)).toMatchObject({
    uses: "actions/cache/save@main",
    with: { path: ".pr-review/image-id", key: "${{ steps.image.outputs.cache-primary-key }}" },
  });
});

test("the SDK recipe caches clean tools and gives only the reviewer the PR and a grant", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "sdk-review-"));
  const sha = "a".repeat(40);
  const body = "Untrusted\n$(echo $FREESTYLE_API_KEY)";
  const event = join(dir.path, "event.json");
  const image = join(dir.path, "image-id");
  writeFileSync(event, JSON.stringify({ pull_request: { number: 42, body, head: { sha } } }));

  // Run the copyable file unchanged in a separate process. No network or real sandboxes.
  const fixture = `
    import { Beachside } from "beachside";
    const report = { boxes: [], exec: [] };
    globalThis.fetch = async () => { throw Error("Unexpected network request"); };
    Beachside.connect = async (_, options) => ({
      sandboxes: { async with(input, run) {
        report.boxes.push({ ...input, grant: !!input.grant?.acquire });
        return run({
          snapshot: () => ({ snapshot: { reference: { nativeId: "sh-prepared" } } }),
          exec(command) {
            report.exec.push(command);
            return { stdoutText: () => process.env.PI_REPLY };
          },
          makeDirectory() {},
          writeTextFile: (_, text) => { report.models = JSON.parse(text); },
        });
      }},
      close() { console.log(JSON.stringify({ ...report, ...options })); },
    });
    await import("./recipes/review.ts");
  `;

  for (const reply of ["1234", "SKIPPED", ""]) {
    const cold = reply === "1234";
    const model = cold ? "sample/model" : "deepseek/deepseek-v4.1-flash-1017";

    const result = Bun.spawnSync([process.execPath, "-e", fixture], {
      cwd: import.meta.dir,
      env: {
        GITHUB_EVENT_PATH: event,
        GITHUB_REPOSITORY: "acme/web",
        GITHUB_RUN_ID: "1",
        REVIEW_IMAGE_FILE: image,
        REVIEW_MODEL: cold ? model : "",
        PI_REPLY: reply,
        FREESTYLE_API_KEY: "fixture-provider",
        BEACHSIDE_BROKER_URL: "https://broker.example.com",
        BEACHSIDE_BROKER_AUDIENCE: "fixture-audience",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.com/oidc",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-oidc",
      },
    });

    expect(result.exitCode).toBe(reply ? 0 : 1);

    if (!reply) expect(result.stderr.toString()).toContain("Check GitHub before retrying");
    const output = result.stdout.toString();
    expect(output).not.toContain("fixture-provider");
    expect(output).not.toContain("fixture-oidc");
    const { cloud, boxes, exec, models } = JSON.parse(output);
    expect(cloud).toEqual({ githubActionsOidc: true, trace: true });
    expect(boxes).toHaveLength(cold ? 2 : 1);

    if (cold) {
      expect(boxes[0]).toMatchObject({ grant: false, cloud: false, trace: false });
      expect(boxes[0].setup.join(" ")).toContain("@beachside/pi-otel@latest");
      expect(readFileSync(image, "utf8")).toBe("sh-prepared");
    }

    expect(boxes.at(-1)).toMatchObject({
      environment: { kind: "prepared", value: "sh-prepared" },
      trace: true,
      grant: true,
    });
    expect(exec[1].slice(-3)).toEqual(["--depth=1", "https://github.com/acme/web.git", sha]);
    expect(models.providers.broker).toMatchObject({
      apiKey: "$OPENROUTER_API_KEY",
      models: [
        {
          id: model,
          maxTokens: cold ? 8192 : 16_384,
          compat: { maxTokensField: "max_tokens", supportsStore: false },
        },
      ],
    });
    const pi = exec.at(-1);
    expect(pi.stdin).toBe(`Review this PR.\nPR body\n${body}`);
    expect(pi.trace).toBe(true);
    expect(pi.env.OTEL_SERVICE_NAME).toBe("pi-pr-review");
    const args = pi.command.argv;
    expect(args).toContain("./node_modules/@beachside/pi-otel");
    expect(args).toContain(model);
    expect(args.join(" ")).not.toContain(body);
    expect(args.at(-1)).toContain("acme/web#42");
    expect(args.at(-1)).toContain("probe");
  }
});
