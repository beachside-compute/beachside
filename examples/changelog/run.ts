import { createCredentialBroker, githubActionsOidc } from "@beachside/credential-client";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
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

const NOTES_PATH = "/tmp/changelog-notes.md";

const ENTRY_PATH = "/tmp/changelog-entry.md";

const POST_PATH = "/tmp/changelog-post.txt";

/** Entries live here, one `YYYY-MM-DD.md` per week. */
export const ENTRY_DIR = "apps/docs/src/content/changelog";

const ENTRY_FRONTMATTER = /^---\ntitle: .+\ndescription: .+\n---\n/;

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
 * Run Pi in the review image. The model key comes from the sandbox grant. The release notes are
 * the only repository data, and Pi's files are read back instead of letting it push or post.
 */
export async function draftWithPi(
  box: Box,
  gateway: SelectedGateway,
  prompt: string,
  notes: string,
  signal: AbortSignal,
  options: { debug?: boolean } = {},
) {
  await ensureTools(box, signal);

  const written = await run(
    box,
    {
      command: { kind: "argv", argv: ["/bin/sh", "-c", `cat > ${NOTES_PATH}`] },
      stdin: notes,
      cwd: HOME,
      env: { PATH },
      deadlineSeconds: 60,
      maxOutputBytes: 4_096,
    },
    signal,
  );

  if (written.exitCode !== 0) throw new Error("Writing the release notes failed.");

  await sh(box, `node -e "$SCRIPT"`, "Configuring Pi", signal, {
    env: { SCRIPT: modelsScript(gateway, `${PI_DIR}/models.json`, "changelog") },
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

  return {
    entry: await guestText(box, ENTRY_PATH, signal),
    post: await guestText(box, POST_PATH, signal),
  };
}

function git(args: string[]) {
  const result = spawnSync("git", args, { encoding: "utf8" });

  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);

  return result.stdout.trim();
}

/**
 * Lines added to the packages' changelogs, without the dependency bumps, commit links and credits
 * changesets adds. `+++` lines stay so Pi can tell which package a note is from.
 */
export function releaseNotes(diff: string) {
  return diff
    .split("\n")
    .filter((line) => line.startsWith("+") && line.trim() !== "+")
    .filter((line) => !/^\+(- Updated dependencies|  - @beachside\/|No changes in this)/.test(line))
    .map((line) =>
      line.replace(/ \[`[0-9a-f]+`\]\([^)]*\)/, "").replace(/ Thanks \[@[^\]]+\]\([^)]*\)!/, ""),
    )
    .join("\n");
}

/** Notes since the last entry, or from the last seven days before the first one. */
function notesSince() {
  const base =
    git(["log", "-1", "--format=%H", "--", `${ENTRY_DIR}/*.md`]) ||
    git(["rev-list", "-1", "--before=7 days ago", "HEAD"]);

  return releaseNotes(git(["diff", "-U0", base, "HEAD", "--", "packages/**/CHANGELOG.md"]));
}

async function main() {
  const today = new Date().toISOString().slice(0, 10);
  // Another repository can bring its own notes, prompt and output file, as cloud's what's new does.
  const notesFile = process.env.CHANGELOG_NOTES?.trim();
  const notes = notesFile ? (await readFile(notesFile, "utf8")).trim() : notesSince();
  const path = process.env.CHANGELOG_ENTRY?.trim() || `${ENTRY_DIR}/${today}.md`;

  if (!notes.split("\n").some((line) => line.trim() && !line.startsWith("+++"))) {
    console.log("Nothing new since the last entry.");

    return;
  }

  const prompt = await readFile(
    process.env.CHANGELOG_PROMPT?.trim() || new URL("PROMPT.md", import.meta.url),
    "utf8",
  );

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
        draftWithPi(box, gateway, prompt, notes, signal, {
          debug: process.env.PR_REVIEW_DEBUG?.trim() === "true",
        }),
      { signal, cleanupTimeoutMs: 60_000 },
    );

    if (drafted.entry === null) {
      console.log("Nothing user-visible this week.");

      return;
    }

    if (path.endsWith(".md") && !ENTRY_FRONTMATTER.test(drafted.entry))
      throw new Error("Pi's entry lacks a title or description.");

    const eof = `EOF_${randomUUID()}`;

    await writeFile(path, drafted.entry);
    // The workflow opens the pull request from these.
    await appendFile(
      required(process.env, "GITHUB_OUTPUT"),
      `entry=${path}\npost<<${eof}\n${drafted.post?.trim() ?? ""}\n${eof}\n`,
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
    console.error(error instanceof Error ? error.message : "Changelog draft failed.");
    process.exitCode = 1;
  }
}
