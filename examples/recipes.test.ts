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
