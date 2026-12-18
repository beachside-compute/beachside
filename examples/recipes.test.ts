import { expect, test } from "bun:test";
import { z } from "zod";

const workflow = z.object({
  on: z.record(z.string(), z.unknown()),
  jobs: z.record(
    z.string(),
    z.object({
      if: z.string(),
      steps: z.tuple([z.object({ uses: z.string() }), z.object({ run: z.string() })]),
    }),
  ),
});

for (const [name, modelKey] of [
  ["pi-review", "OPENROUTER_API_KEY"],
  ["code-gardener", "AI_GATEWAY_API_KEY"],
]) {
  test.skipIf(process.platform === "win32")(
    `${name} passes the job token and model key to one sandbox`,
    async () => {
      const file = Bun.file(new URL(`./recipes/${name}.yml`, import.meta.url));
      const { on, jobs } = workflow.parse(Bun.YAML.parse(await file.text()));
      const [job] = Object.values(jobs);
      expect(Object.keys(jobs)).toHaveLength(1);
      expect(job.if).toContain("github.event.repository.default_branch");

      if (name === "pi-review") {
        expect(Object.keys(on)).toEqual(["pull_request_target"]);
        expect(job.if).toContain(
          "github.event.pull_request.head.repo.full_name == github.repository",
        );
      } else {
        expect(on.schedule).toHaveLength(1);
        expect(on).toHaveProperty("workflow_dispatch");
      }

      // Capture the CLI arguments without installing software or contacting a provider.
      const [setup, step] = job.steps;
      expect(setup.uses).toMatch(
        /^beachside-compute\/beachside\/actions\/setup-beachside@[0-9a-f]{40}$/,
      );
      const script = `beachside() { printf '%s\\0' "$@"; }\n${step.run}`;

      const run = (key: string) =>
        Bun.spawnSync(["/bin/bash", "-ec", script], {
          env: { PATH: "", FREESTYLE_API_KEY: "provider-fixture", [modelKey]: key },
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

      for (const command of [args[args.indexOf("--setup-cmd") + 1], args.at(-1)!]) {
        expect(Bun.spawnSync(["/bin/bash", "-nc", command]).exitCode).toBe(0);
      }
    },
  );
}
