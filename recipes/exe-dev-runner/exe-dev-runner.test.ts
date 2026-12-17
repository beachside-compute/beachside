import { expect, test } from "bun:test";
import { NonzeroExitError } from "beachside";
import type { ExecInput, ExecOutput, SandboxListEntry } from "beachside";
import {
  deregisterRunnerScript,
  filterRepoRunners,
  forkRunnerFromBase,
  installBaseToolsScript,
  provisionRunner,
  registerRunnerScript,
  teardownRunnerVm,
} from "./manage";
import { buildRunnerLabels, redact, type ForkableRunnerBox, type RunnerBox } from "./shared";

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

function fakeRunnerBox(
  id: string,
  rules: [(args: readonly string[]) => boolean, ExecOutput][] = [],
) {
  const calls: { argv: readonly string[]; env?: Record<string, string> }[] = [];
  let destroyed = false;
  const forks: { labels?: Record<string, string>; box: ReturnType<typeof fakeRunnerBox> }[] = [];

  const box: RunnerBox & ForkableRunnerBox = {
    id,
    async exec(input) {
      const args = argv(input);

      const env = Array.isArray(input) || !("command" in input) ? undefined : input.env;

      calls.push({ argv: args, env });

      const result = rules.find(([match]) => match(args))?.[1] ?? output(0);

      if (result.exitCode !== 0) throw new NonzeroExitError(result);

      return result;
    },
    async fork(options) {
      const child = fakeRunnerBox(`${id}-fork-${forks.length + 1}`, rules);

      forks.push({ labels: options?.labels, box: child });

      return child.box;
    },
    async destroy() {
      destroyed = true;

      return {
        computeStopped: true,
        retainedResources: [],
      };
    },
  };

  return {
    box,
    calls,
    forks,
    isDestroyed: () => destroyed,
  };
}

const signal = new AbortController().signal;

test("runner labels fit comfortably within exe.dev's 200-byte comment limit", () => {
  const labels = buildRunnerLabels("beachside-compute/beachside", "runner", "exe-dev-1");

  const serialized = Object.entries(labels)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join(" ");

  expect(`beachside: ${serialized}`.length).toBeLessThan(200);
  expect(labels).toEqual({
    role: "gh-runner",
    kind: "runner",
    repo: "beachside-compute/beachside",
    runner: "exe-dev-1",
  });
});

test("installBaseToolsScript installs pinned runner, bun, beachside CLI, and adapters", () => {
  const script = installBaseToolsScript({
    runnerVersion: "2.323.0",
    cliVersion: "0.10.0",
    adapters: ["boxd", "e2b"],
  });

  expect(script).toContain("actions-runner-linux-$arch-2.323.0.tar.gz");
  expect(script).toContain("apt-get install -y -qq nodejs npm");
  expect(script).toContain("bun add -g '@beachside/cli@0.10.0'");
  expect(script).toContain('ln -sf "$HOME/.bun/bin/beachside" /usr/local/bin/beachside');
  expect(script).toContain("actions-runner/.env");
  expect(script).toContain("beachside adapter add 'boxd' 'e2b'");
});

test("registerRunnerScript keeps the registration token in env and supports ephemeral mode", () => {
  const script = registerRunnerScript({
    repository: "beachside-compute/beachside",
    runnerName: "exe-dev-1",
    labels: ["exe-dev", "linux"],
    ephemeral: true,
  });

  expect(script).toContain('--token "$RUNNER_TOKEN"');
  expect(script).toContain("--labels 'exe-dev,linux'");
  expect(script).toContain("--ephemeral");
  expect(script).toContain("sudo -n ./svc.sh install");
  expect(script).toContain("sudo -n ./svc.sh start");
});

test("provisionRunner installs tools and registers the runner with token in env", async () => {
  const fake = fakeRunnerBox("vm-1");

  await provisionRunner(
    fake.box,
    { runnerVersion: "2.323.0", adapters: ["boxd"] },
    {
      repository: "beachside-compute/beachside",
      runnerName: "exe-dev-main",
      registrationToken: "ATOKEN12345678901234567890",
      labels: ["exe-dev"],
    },
    signal,
  );

  expect(fake.calls).toHaveLength(2);
  expect(fake.calls[0]?.argv.join(" ")).toContain("actions-runner");
  expect(fake.calls[1]?.env?.RUNNER_TOKEN).toBe("ATOKEN12345678901234567890");
  expect(fake.calls[1]?.argv.join(" ")).not.toContain("ATOKEN12345678901234567890");
});

test("forkRunnerFromBase forks the base VM and registers without reinstalling tools", async () => {
  const base = fakeRunnerBox("vm-base");

  const forked = await forkRunnerFromBase(
    base.box,
    {
      repository: "beachside-compute/beachside",
      runnerName: "exe-dev-2",
      registrationToken: "ATOKEN99999999999999999999",
      labels: ["exe-dev"],
    },
    signal,
  );

  expect(forked.id).toBe("vm-base-fork-1");
  expect(base.forks).toHaveLength(1);
  expect(base.forks[0]?.labels).toMatchObject({
    role: "gh-runner",
    kind: "runner",
    runner: "exe-dev-2",
  });
  expect(base.forks[0]?.box.calls).toHaveLength(1);
  expect(base.forks[0]?.box.calls[0]?.argv.join(" ")).toContain("./config.sh");
});

test("teardownRunnerVm deregisters and destroys the VM, and still destroys if deregister fails", async () => {
  const clean = fakeRunnerBox("vm-clean");

  await teardownRunnerVm(clean.box, "AREMOVE12345678901234567890", signal);

  expect(clean.calls).toHaveLength(1);
  expect(clean.calls[0]?.argv.join(" ")).toContain(deregisterRunnerScript());
  expect(clean.isDestroyed()).toBe(true);

  const stale = fakeRunnerBox("vm-stale", [[() => true, output(1, "", "already removed")]]);

  await teardownRunnerVm(stale.box, "AREMOVE12345678901234567890", signal);

  expect(stale.isDestroyed()).toBe(true);
});

test("filterRepoRunners separates repo runners, base VMs, other repos, and destroyed entries", () => {
  const entries: SandboxListEntry[] = [
    {
      id: "vm-runner",
      state: "running",
      labels: { role: "gh-runner", kind: "runner", repo: "beachside-compute/beachside" },
      createdAt: "2026-12-14T00:00:00Z",
      reference: null,
    },
    {
      id: "vm-base",
      state: "running",
      labels: { role: "gh-runner", kind: "base", repo: "beachside-compute/beachside" },
      createdAt: "2026-12-14T00:00:00Z",
      reference: null,
    },
    {
      id: "vm-other-repo",
      state: "running",
      labels: { role: "gh-runner", kind: "runner", repo: "other/repo" },
      createdAt: "2026-12-14T00:00:00Z",
      reference: null,
    },
    {
      id: "vm-dead",
      state: "destroyed",
      labels: { role: "gh-runner", kind: "runner", repo: "beachside-compute/beachside" },
      createdAt: "2026-12-14T00:00:00Z",
      reference: null,
    },
  ];

  expect(filterRepoRunners(entries, "beachside-compute/beachside").map((e) => e.id)).toEqual([
    "vm-runner",
  ]);
  expect(
    filterRepoRunners(entries, "beachside-compute/beachside", { includeBase: true }).map(
      (e) => e.id,
    ),
  ).toEqual(["vm-runner", "vm-base"]);
});

test("redact masks exe.dev tokens and GitHub runner tokens", () => {
  expect(redact("token exe0.abcdef1234567890 gh ghp_9876543210abcdef")).toBe(
    "token exe0.[redacted] gh ghp_[redacted]",
  );
});
