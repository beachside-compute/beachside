import { createCredentialBroker, githubActionsOidc } from "@beachside/credential-client";
import { readFile, rm, writeFile } from "node:fs/promises";
import { modelsScript, selectGateway } from "../pr-review/gateway";
import type { SelectedGateway } from "../pr-review/gateway";
import {
  connectPrepared,
  ensureTools,
  HOME,
  PATH,
  PI,
  redact,
  required,
  run,
  savedImage,
  sh,
  type Box,
} from "../pr-review/shared";

/** Same Pi config directory the pull request review writes `models.json` into. */
const PI_DIR = `${HOME}/.pi/agent`;

const LABEL = "beachside.changelog";

/** Sandbox and grant both expire on their own. Pi does not receive a GitHub token. */
const LIFETIME_SECONDS = 1_800;

const INPUT_PATH = "/tmp/changelog-input.json";

const DECISION_PATH = "/tmp/changelog-decision.json";

const ENTRY_PATH = "/tmp/changelog-entry.md";

/** Pi invocation copied from the review job: pinned binary, same flags, model from the broker. */
export function piArgv(prompt: string, model: string): string[] {
  return [
    "/bin/sh",
    "-c",
    'exec "$@" </dev/null',
    "pi",
    PI,
    "--print",
    "--no-session",
    "--model",
    model,
    "--tools",
    "read,bash,grep,find,ls",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    prompt,
  ];
}

async function guestText(box: Box, path: string, signal: AbortSignal): Promise<string | null> {
  const result = await run(
    box,
    {
      command: { kind: "argv", argv: ["cat", path] },
      cwd: HOME,
      env: { PATH },
      deadlineSeconds: 30,
      maxOutputBytes: 100_000,
    },
    signal,
  );

  if (result.exitCode !== 0) return null;

  if (result.truncated) throw new Error(`${path} was truncated.`);

  return result.stdoutText({ full: true });
}

/**
 * Run Pi in the review image. The model key comes from the sandbox grant. The changelog input is
 * the only repository data, and Pi's files are read back instead of letting it push or post.
 */
export async function draftWithPi(
  box: Box,
  gateway: SelectedGateway,
  prompt: string,
  input: string,
  signal: AbortSignal,
  options: { debug?: boolean } = {},
) {
  await ensureTools(box, signal);

  const written = await run(
    box,
    {
      command: { kind: "argv", argv: ["/bin/sh", "-c", `cat > ${INPUT_PATH}`] },
      stdin: input,
      cwd: HOME,
      env: { PATH },
      deadlineSeconds: 60,
      maxOutputBytes: 4_096,
    },
    signal,
  );

  if (written.exitCode !== 0) throw new Error("Writing the changelog input failed.");

  await sh(box, `node -e "$SCRIPT"`, "Configuring Pi", signal, {
    env: { SCRIPT: modelsScript(gateway, `${PI_DIR}/models.json`) },
  });

  console.log(`Drafting with ${gateway.model} through ${gateway.name}.`);

  const result = await run(
    box,
    {
      command: { kind: "argv", argv: piArgv(prompt, `${gateway.id}/${gateway.model}`) },
      cwd: HOME,
      env: { PATH, PI_TELEMETRY: "0" },
      deadlineSeconds: 1_200,
      maxOutputBytes: 262_144,
    },
    signal,
  );

  if (options.debug) process.stdout.write(redact(result.stdoutText({ full: true })));
  else
    console.log(`Pi exited with ${result.exitCode} after printing ${result.stdout.length} bytes.`);

  if (result.exitCode !== 0) {
    const stderr = redact(result.stderrText({ full: true }));

    process.stderr.write(
      `${(options.debug ? stderr : stderr.split("\n").slice(-20).join("\n")).trim()}\n`,
    );
    throw new Error(`Pi exited with ${result.exitCode}.`);
  }

  const decisionText = await guestText(box, DECISION_PATH, signal);

  if (decisionText === null) throw new Error("Pi did not write a changelog decision.");

  return { decisionText, entryText: await guestText(box, ENTRY_PATH, signal) };
}

async function main() {
  const inputPath = required(process.env, "CHANGELOG_INPUT");
  const decisionPath = required(process.env, "CHANGELOG_DECISION");
  const entryPath = required(process.env, "CHANGELOG_ENTRY");
  const promptPath = process.env.CHANGELOG_PROMPT?.trim() || ".github/changelog/PROMPT.md";
  const prompt = await readFile(promptPath, "utf8");
  const input = await readFile(inputPath, "utf8");

  if (!prompt.trim()) throw new Error(`Changelog prompt ${promptPath} is empty.`);

  if (!input.includes('"weekOf"')) throw new Error("Changelog input is missing weekOf.");

  const gateway = selectGateway(process.env);
  const issuerKey = process.env.BEACHSIDE_BROKER_ISSUER_KEY?.trim();

  const broker = createCredentialBroker({
    url: required(process.env, "BEACHSIDE_BROKER_URL"),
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

  const interrupt = new AbortController();
  const stop = () => interrupt.abort();

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const signal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(LIFETIME_SECONDS * 1000)]);

  const client = await connectPrepared(
    {
      apiKey: required(process.env, "FREESTYLE_API_KEY"),
      image: await savedImage(process.env.REVIEW_IMAGE_FILE),
      lifetimeSeconds: LIFETIME_SECONDS,
    },
    signal,
  );

  try {
    const drafted = await client.sandboxes.with(
      {
        grant: broker.sandbox({
          integrations: [gateway.integration],
          ttlSeconds: LIFETIME_SECONDS,
          label: "changelog",
        }),
        labels: { [LABEL]: process.env.GITHUB_RUN_ID?.trim() || "manual" },
      },
      (box) =>
        draftWithPi(box, gateway, prompt, input, signal, {
          debug: process.env.PR_REVIEW_DEBUG?.trim() === "true",
        }),
      { signal, cleanupTimeoutMs: 60_000 },
    );

    await writeFile(decisionPath, drafted.decisionText);

    if (drafted.entryText === null) await rm(entryPath, { force: true });
    else await writeFile(entryPath, drafted.entryText);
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
    console.error(error instanceof Error ? error.message : "Changelog draft failed.");
    process.exitCode = 1;
  }
}
