import type { BeachsideClient, SandboxListEntry } from "beachside";
import {
  buildRunnerLabels,
  connectExeDev,
  DEFAULT_ADAPTERS,
  DEFAULT_RUNNER_VERSION,
  loadExeCredentials,
  mintGitHubRunnerToken,
  redact,
  required,
  RUNNER_DIR,
  RUNNER_ROLE,
  sh,
  type ForkableRunnerBox,
  type RunnerBox,
} from "./shared";

export interface InstallOptions {
  runnerVersion: string;
  cliVersion?: string;
  adapters: readonly string[];
}

export interface RegisterOptions {
  repository: string;
  runnerName: string;
  registrationToken: string;
  labels: readonly string[];
  ephemeral?: boolean;
}

/**
 * Install the GitHub Actions runner binary, Node/Bun, and `@beachside/cli` plus any provider
 * adapters inside an `exeuntu` VM. Runs without registering so the VM can also serve as a
 * forkable golden base.
 */
export function installBaseToolsScript(options: InstallOptions): string {
  const cliPkg = options.cliVersion ? `@beachside/cli@${options.cliVersion}` : "@beachside/cli";

  const adapterInstall =
    options.adapters.length > 0
      ? `beachside adapter add ${options.adapters.map((a) => shellQuote(a)).join(" ")}`
      : "true";

  return [
    "set -eu",
    'case "$(uname -m)" in',
    "  x86_64) arch=x64 ;;",
    "  aarch64) arch=arm64 ;;",
    '  *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;',
    "esac",
    `mkdir -p ${shellQuote(RUNNER_DIR)}`,
    `if [ ! -x ${shellQuote(`${RUNNER_DIR}/config.sh`)} ]; then`,
    `  url="https://github.com/actions/runner/releases/download/v${options.runnerVersion}/actions-runner-linux-$arch-${options.runnerVersion}.tar.gz"`,
    '  curl -fsSL "$url" -o /tmp/actions-runner.tar.gz',
    `  tar -xzf /tmp/actions-runner.tar.gz -C ${shellQuote(RUNNER_DIR)}`,
    "  rm -f /tmp/actions-runner.tar.gz",
    "fi",
    "if ! command -v npm >/dev/null 2>&1; then",
    "  export DEBIAN_FRONTEND=noninteractive",
    "  sudo -n apt-get update -qq",
    "  sudo -n apt-get install -y -qq nodejs npm >/dev/null",
    "fi",
    "if ! command -v bun >/dev/null 2>&1; then curl -fsSL https://bun.sh/install | bash; fi",
    'export PATH="$HOME/.bun/bin:/usr/local/bin:$PATH"',
    `bun add -g ${shellQuote(cliPkg)}`,
    'sudo -n ln -sf "$HOME/.bun/bin/bun" /usr/local/bin/bun',
    'sudo -n ln -sf "$HOME/.bun/bin/beachside" /usr/local/bin/beachside',
    `printf 'PATH=%s\\n' "$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin" > ${shellQuote(`${RUNNER_DIR}/.env`)}`,
    adapterInstall,
    "beachside --version",
  ].join("\n");
}

/**
 * Register the runner with GitHub and start it under systemd. The one-time registration token is
 * passed via `RUNNER_TOKEN` in command env rather than interpolated into the script string.
 */
export function registerRunnerScript(options: Omit<RegisterOptions, "registrationToken">): string {
  const labelsCsv = options.labels.join(",");
  const ephemeralFlag = options.ephemeral ? " --ephemeral" : "";
  const repoUrl = `https://github.com/${options.repository}`;

  return [
    "set -eu",
    `cd ${shellQuote(RUNNER_DIR)}`,
    `./config.sh --unattended --replace --url ${shellQuote(repoUrl)} --token "$RUNNER_TOKEN" --name ${shellQuote(options.runnerName)} --labels ${shellQuote(labelsCsv)}${ephemeralFlag}`,
    "sudo -n ./svc.sh install",
    "sudo -n ./svc.sh start",
    "sudo -n ./svc.sh status",
  ].join("\n");
}

/** Stop the systemd runner service and remove the runner registration cleanly from GitHub. */
export function deregisterRunnerScript(): string {
  return [
    "set -eu",
    `cd ${shellQuote(RUNNER_DIR)}`,
    "sudo -n ./svc.sh stop || true",
    "sudo -n ./svc.sh uninstall || true",
    './config.sh remove --token "$RUNNER_TOKEN"',
  ].join("\n");
}

export async function prepareBaseVm(
  box: Pick<RunnerBox, "exec">,
  options: InstallOptions,
  signal: AbortSignal,
): Promise<void> {
  await sh(box, installBaseToolsScript(options), "Installing runner and Beachside CLI", signal, {
    deadlineSeconds: 600,
  });
}

export async function registerRunnerOnVm(
  box: Pick<RunnerBox, "exec">,
  options: RegisterOptions,
  signal: AbortSignal,
): Promise<void> {
  await sh(
    box,
    registerRunnerScript({
      repository: options.repository,
      runnerName: options.runnerName,
      labels: options.labels,
      ephemeral: options.ephemeral,
    }),
    "Registering GitHub Actions runner",
    signal,
    {
      env: { RUNNER_TOKEN: options.registrationToken },
      deadlineSeconds: 180,
    },
  );
}

/** Provision a brand-new exe.dev VM, install tools, register it, and start the runner service. */
export async function provisionRunner(
  box: Pick<RunnerBox, "exec">,
  install: InstallOptions,
  register: RegisterOptions,
  signal: AbortSignal,
): Promise<void> {
  await prepareBaseVm(box, install, signal);
  await registerRunnerOnVm(box, register, signal);
}

/** Fork a prepared base VM into a fresh runner VM and register it without reinstalling tools. */
export async function forkRunnerFromBase(
  baseBox: ForkableRunnerBox,
  register: RegisterOptions,
  signal: AbortSignal,
): Promise<RunnerBox> {
  const forked = await baseBox.fork(
    {
      labels: buildRunnerLabels(register.repository, "runner", register.runnerName),
    },
    { signal },
  );

  try {
    await registerRunnerOnVm(forked, register, signal);

    return forked;
  } catch (error) {
    await forked.destroy({ signal }).catch(() => undefined);
    throw error;
  }
}

/** Deregister the runner from GitHub (when a removal token is provided) and destroy the VM. */
export async function teardownRunnerVm(
  box: Pick<RunnerBox, "exec" | "destroy">,
  removalToken: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (removalToken) {
    try {
      await sh(box, deregisterRunnerScript(), "Deregistering GitHub Actions runner", signal, {
        env: { RUNNER_TOKEN: removalToken },
        deadlineSeconds: 120,
      });
    } catch (error) {
      const msg = error instanceof Error ? redact(error.message) : "deregistration failed";

      console.warn(`Warning: ${msg}; proceeding to destroy VM.`);
    }
  }

  await box.destroy({ signal });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function parseAdapters(raw: string | undefined): string[] {
  if (!raw?.trim()) return [...DEFAULT_ADAPTERS];

  const items: string[] = [];

  for (const part of raw.split(/[,\s]+/)) {
    const trimmed = part.trim();

    if (trimmed) items.push(trimmed);
  }

  return items;
}

function parseLabels(raw: string | undefined): string[] {
  const labels = ["exe-dev"];

  if (!raw?.trim()) return labels;

  for (const part of raw.split(",")) {
    const trimmed = part.trim();

    if (trimmed && !labels.includes(trimmed)) labels.push(trimmed);
  }

  return labels;
}

export function filterRepoRunners(
  entries: readonly SandboxListEntry[],
  repository: string,
  options: { includeBase?: boolean } = {},
): SandboxListEntry[] {
  return entries.filter(
    (entry) =>
      entry.state !== "destroyed" &&
      entry.labels?.role === RUNNER_ROLE &&
      entry.labels?.repo === repository &&
      (options.includeBase || entry.labels?.kind === "runner"),
  );
}

async function listRunners(
  client: BeachsideClient,
  repository: string,
  signal: AbortSignal,
): Promise<SandboxListEntry[]> {
  const items: SandboxListEntry[] = [];
  let cursor: string | undefined;

  do {
    if (signal.aborted) throw signal.reason;

    const page = await client.sandboxes.list({ cursor, limit: 100 });

    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);

  return filterRepoRunners(items, repository, { includeBase: true });
}

async function main() {
  const command = process.argv[2] || "status";
  const repository = required(process.env, "GITHUB_REPOSITORY");
  const credentials = await loadExeCredentials(process.env);
  const runnerVersion = process.env.RUNNER_VERSION?.trim() || DEFAULT_RUNNER_VERSION;
  const cliVersion = process.env.BEACHSIDE_CLI_VERSION?.trim() || undefined;
  const adapters = parseAdapters(process.env.RUNNER_ADAPTERS);
  const ghLabels = parseLabels(process.env.RUNNER_LABELS);
  const ephemeral = process.env.RUNNER_EPHEMERAL?.trim() === "true";

  const runnerName =
    process.env.RUNNER_NAME?.trim() || `exe-dev-${Date.now().toString(36).slice(-5)}`;

  const interrupt = new AbortController();
  const stop = () => interrupt.abort();

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const signal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(900_000)]);

  const client = await connectExeDev(
    {
      ...credentials,
      placement: process.env.EXE_PLACEMENT?.trim() === "standalone" ? "standalone" : "default",
    },
    signal,
  );

  try {
    if (command === "status") {
      const entries = await listRunners(client, repository, signal);

      if (entries.length === 0) {
        console.log(`No exe.dev runner VMs found for ${repository}.`);

        return;
      }

      for (const entry of entries) {
        console.log(
          `${entry.id}  kind=${entry.labels?.kind ?? "unknown"}  name=${entry.labels?.runner ?? "-"}  created=${entry.createdAt ?? "-"}`,
        );
      }

      return;
    }

    if (command === "base") {
      const box = await client.sandboxes.create(
        { labels: buildRunnerLabels(repository, "base") },
        { signal },
      );

      try {
        await prepareBaseVm(box, { runnerVersion, cliVersion, adapters }, signal);
        console.log(`Prepared golden base VM ${box.id} for ${repository}.`);
      } catch (error) {
        await box.destroy({ signal }).catch(() => undefined);
        throw error;
      }

      return;
    }

    if (command === "provision") {
      const registrationToken =
        process.env.RUNNER_REGISTRATION_TOKEN?.trim() ||
        mintGitHubRunnerToken(repository, "registration");

      const box = await client.sandboxes.create(
        { labels: buildRunnerLabels(repository, "runner", runnerName) },
        { signal },
      );

      try {
        await provisionRunner(
          box,
          { runnerVersion, cliVersion, adapters },
          { repository, runnerName, registrationToken, labels: ghLabels, ephemeral },
          signal,
        );
        console.log(`Runner ${runnerName} is online on exe.dev VM ${box.id}.`);
      } catch (error) {
        await box.destroy({ signal }).catch(() => undefined);
        throw error;
      }

      return;
    }

    if (command === "fork") {
      const entries = await listRunners(client, repository, signal);
      const baseEntry = entries.find((entry) => entry.labels?.kind === "base");

      if (!baseEntry?.reference)
        throw new Error(`No prepared base VM found for ${repository}. Run \`bun run base\` first.`);

      const baseBox = await client.sandboxes.get(baseEntry.reference, { signal });

      const registrationToken =
        process.env.RUNNER_REGISTRATION_TOKEN?.trim() ||
        mintGitHubRunnerToken(repository, "registration");

      const forked = await forkRunnerFromBase(
        baseBox,
        { repository, runnerName, registrationToken, labels: ghLabels, ephemeral },
        signal,
      );

      console.log(`Forked runner ${runnerName} onto exe.dev VM ${forked.id} from ${baseEntry.id}.`);

      return;
    }

    if (command === "teardown") {
      const includeBase = process.argv.includes("--all");
      const entries = await listRunners(client, repository, signal);
      const targets = entries.filter((entry) => includeBase || entry.labels?.kind === "runner");

      if (targets.length === 0) {
        console.log(`No runner VMs to tear down for ${repository}.`);

        return;
      }

      const removalToken =
        process.env.RUNNER_REMOVAL_TOKEN?.trim() || mintGitHubRunnerToken(repository, "remove");

      for (const entry of targets) {
        if (!entry.reference) continue;

        const box = await client.sandboxes.get(entry.reference, { signal });

        await teardownRunnerVm(
          box,
          entry.labels?.kind === "runner" ? removalToken : undefined,
          signal,
        );
        console.log(`Destroyed exe.dev VM ${entry.id}.`);
      }

      return;
    }

    throw new Error(
      `Unknown command ${JSON.stringify(command)}. Use provision, base, fork, status, or teardown.`,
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
    console.error(
      error instanceof Error ? redact(error.message) : "exe.dev runner command failed.",
    );
    process.exitCode = 1;
  }
}
