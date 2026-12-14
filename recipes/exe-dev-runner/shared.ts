import { exeDev } from "@beachside/exe-dev";
import { Beachside, NonzeroExitError } from "beachside";
import type { BeachsideClient, ExecInput, ExecOutput, SandboxHandle } from "beachside";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";

export const RUNNER_ROLE = "gh-runner";

export const RUNNER_DIR = "/home/exedev/actions-runner";

export const DEFAULT_RUNNER_VERSION = "2.323.0";

export const DEFAULT_ADAPTERS = ["boxd", "e2b"] as const;

export type RunnerKind = "base" | "runner";

export type RunnerLabels =
  | { role: typeof RUNNER_ROLE; kind: RunnerKind; repo: string }
  | { role: typeof RUNNER_ROLE; kind: RunnerKind; repo: string; runner: string };

/**
 * Compact labels that stay well under exe.dev's 200-byte VM comment budget.
 * `repo` uses `/` which the adapter percent-encodes safely.
 */
export function buildRunnerLabels(
  repository: string,
  kind: RunnerKind,
  extraName?: string,
): RunnerLabels {
  if (extraName) {
    return {
      role: RUNNER_ROLE,
      kind,
      repo: repository,
      runner: extraName,
    };
  }

  return {
    role: RUNNER_ROLE,
    kind,
    repo: repository,
  };
}

/** Minimal sandbox surface used by the runner manager so offline tests can pass a fake. */
export type RunnerBox = Pick<SandboxHandle, "id" | "exec" | "destroy">;

export interface ForkableRunnerBox {
  fork(
    options?: { labels?: Record<string, string> },
    callOptions?: { signal?: AbortSignal },
  ): Promise<RunnerBox>;
}

export async function run(
  box: Pick<SandboxHandle, "exec">,
  input: ExecInput,
  signal: AbortSignal,
): Promise<ExecOutput> {
  try {
    return await box.exec(input, { signal });
  } catch (error) {
    if (error instanceof NonzeroExitError) return error.result;

    throw error;
  }
}

export function redact(text: string): string {
  return text.replace(
    /\b(exe[01]\.|github_pat_|gh[pousr]_|A[A-Z0-9]{20,})[A-Za-z0-9_.-]*/g,
    (_, prefix: string) => `${prefix}[redacted]`,
  );
}

export function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();

  if (!value) throw new Error(`Set ${name}.`);

  return value;
}

export async function sh(
  box: Pick<SandboxHandle, "exec">,
  script: string,
  stage: string,
  signal: AbortSignal,
  options: { cwd?: string; env?: Record<string, string>; deadlineSeconds?: number } = {},
): Promise<ExecOutput> {
  const result = await run(
    box,
    {
      command: { kind: "argv", argv: ["/bin/sh", "-c", script] },
      ...(options.cwd !== undefined && { cwd: options.cwd }),
      ...(options.env !== undefined && { env: options.env }),
      deadlineSeconds: options.deadlineSeconds ?? 300,
      maxOutputBytes: 131_072,
    },
    signal,
  );

  if (result.exitCode !== 0) {
    const reason = redact(
      result.stderrText({ full: true }).trim().split("\n").at(-1)?.slice(0, 300) ?? "",
    );

    throw new Error(`${stage} failed (exit ${result.exitCode}).${reason ? ` ${reason}` : ""}`);
  }

  return result;
}

export interface ExeDevSetup {
  token?: string;
  sshKey?: string;
  placement?: "default" | "standalone";
  vcpus?: number;
  memoryMiB?: number;
}

export function connectExeDev(setup: ExeDevSetup, signal: AbortSignal): Promise<BeachsideClient> {
  return Beachside.connect(
    exeDev({
      ...(setup.token !== undefined && { token: setup.token }),
      ...(setup.sshKey !== undefined && { sshKey: setup.sshKey }),
      placement: setup.placement ?? "default",
      ...(setup.vcpus !== undefined &&
        setup.memoryMiB !== undefined && {
          resources: { vcpus: setup.vcpus, memoryMiB: setup.memoryMiB },
        }),
    }),
    { signal },
  );
}

export async function loadExeCredentials(
  env: Record<string, string | undefined>,
): Promise<{ token?: string; sshKey?: string }> {
  const token = env.EXE_API_KEY?.trim() || undefined;
  const keyFile = env.EXE_SSH_KEY_FILE?.trim();
  const sshKey = keyFile ? (await readFile(keyFile, "utf8")).trim() : undefined;

  if (!token && !sshKey) throw new Error("Set EXE_API_KEY or EXE_SSH_KEY_FILE.");

  return { token, sshKey };
}

/** Mint a short-lived (1 hour) runner registration or removal token using `gh`. */
export function mintGitHubRunnerToken(repository: string, kind: "registration" | "remove"): string {
  const endpoint =
    kind === "registration"
      ? `repos/${repository}/actions/runners/registration-token`
      : `repos/${repository}/actions/runners/remove-token`;

  const result = spawnSync("gh", ["api", "-X", "POST", endpoint, "--jq", ".token"], {
    encoding: "utf8",
  });

  if (result.status !== 0)
    throw new Error(`Minting GitHub ${kind} token failed: ${redact(result.stderr.trim())}`);

  const token = result.stdout.trim();

  if (!token) throw new Error(`GitHub returned an empty ${kind} token.`);

  return token;
}
