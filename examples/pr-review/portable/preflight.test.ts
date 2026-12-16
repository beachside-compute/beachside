import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preflight } from "./preflight";

const hidden = "other-private-metadata";
const repo = "acme/web";
const router = { kind: "openrouter", id: "reviews-router" };

const data = {
  repository: repo,
  github: ["github-42"],
  integrations: [router, { kind: "kilo", id: "other-model" }],
};

const present = [{ total_count: 1, secrets: [{ name: "FREESTYLE_API_KEY" }] }];
const absent = [{ total_count: 1, secrets: [{ name: hidden }] }];

function fixture(
  options: {
    repoSecrets?: typeof present | null;
    orgSecrets?: typeof present | null;
    personal?: boolean;
    connections?: typeof data & {
      githubPermissions?: Record<string, Record<string, string>> | null;
    };
  } = {},
) {
  const calls: string[] = [];

  async function execute(command: string, args: string[]) {
    calls.push([command, ...args].join(" "));

    if (command === "beachside")
      return JSON.stringify({
        ok: true,
        data: { ...(options.connections ?? data), keyHint: hidden },
      });

    if (args[0] === "repo")
      return JSON.stringify({ nameWithOwner: repo, isInOrganization: !options.personal });

    const secrets = args.at(-1)?.includes("organization-secrets")
      ? options.orgSecrets
      : options.repoSecrets;

    if (secrets === null) throw new Error(hidden);

    return JSON.stringify(secrets ?? absent);
  }

  return { calls, execute };
}

test("use custom integration IDs and repository or shared organization secret metadata", async () => {
  for (const options of [{ repoSecrets: present }, { repoSecrets: null, orgSecrets: present }]) {
    const { execute, calls } = fixture(options);
    expect(await preflight(["--broker", "local"], execute)).toEqual({
      repository: repo,
      github: "github-42",
      openrouter: router.id,
      secret: "present",
      requirements: [],
    });
    expect(calls).toContain("beachside workflow inspect acme/web --json --broker local");
    expect(calls.every((call) => !call.includes("--apply"))).toBe(true);
  }
});

test("never infer availability from a different integration, an unreadable page or a partial result", async () => {
  const { execute } = fixture({
    connections: { ...data, github: [], integrations: [data.integrations[1]!] },
  });

  expect((await preflight([], execute)).requirements).toEqual([
    "github_unavailable",
    "openrouter_unavailable",
    "freestyle_secret_missing",
  ]);

  for (const options of [
    { repoSecrets: null },
    { orgSecrets: null },
    { repoSecrets: [{ total_count: 2, secrets: [] }] },
  ]) {
    const result = await preflight([], fixture(options).execute);
    expect(result.requirements).toEqual(["freestyle_secret_unverified"]);
    expect(JSON.stringify(result)).not.toContain(hidden);
  }

  const personal = fixture({ personal: true, orgSecrets: present });
  expect((await preflight([], personal.execute)).secret).toBe("missing");
  expect(personal.calls).toHaveLength(3);
});

test("resolve ambiguous choices explicitly and never substitute for a missing requested connection", async () => {
  const { execute } = fixture({
    repoSecrets: present,
    connections: {
      ...data,
      github: ["one", "two"],
      integrations: [router, { ...router, id: "other" }],
    },
  });

  expect((await preflight([], execute)).requirements).toEqual([
    "github_ambiguous",
    "openrouter_ambiguous",
  ]);
  expect(await preflight(["--github", "two", "--openrouter", "other"], execute)).toMatchObject({
    github: "two",
    openrouter: "other",
    requirements: [],
  });
  expect(
    (await preflight(["--github", "missing", "--openrouter", "other"], execute)).requirements,
  ).toEqual(["github_unavailable"]);
});

test("choose only a hosted installation with contents read and pull requests write", async () => {
  const { execute } = fixture({
    repoSecrets: present,
    connections: {
      ...data,
      github: ["read", "review", "unknown"],
      githubPermissions: {
        read: { contents: "read" },
        review: { contents: "read", pull_requests: "write" },
      },
    },
  });

  expect((await preflight([], execute)).github).toBe("review");
  expect((await preflight(["--github", "read"], execute)).requirements).toEqual([
    "github_unavailable",
  ]);
  const own = fixture({ repoSecrets: present, connections: { ...data, githubPermissions: null } });
  expect((await preflight([], own.execute)).github).toBe("github-42");
});

test("the documented command ignores consumer preloads and repo overrides", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "review-preflight-"));

  try {
    await writeFile(join(cwd, "bunfig.toml"), 'preload = ["./pre.ts"]');
    await writeFile(join(cwd, "pre.ts"), 'throw new Error("checkout preload ran")');
    await writeFile(join(cwd, ".env"), "BEACHSIDE_TOKEN=unexpected");
    await writeFile(
      join(cwd, "gh"),
      `#!/bin/sh
test -z "$GH_REPO$GIT_DIR$BEACHSIDE_BROKER_ADMIN_KEY" || exit 2
test "$GH_HOST" = github.com && test "$GH_TOKEN" = fixture && test "$SSL_CERT_FILE" = /ca.pem || exit 3
if test "$1" = repo; then
  echo '{"nameWithOwner":"acme/web","isInOrganization":false}'
else
  echo '${JSON.stringify(present)}'
fi
`,
      { mode: 0o700 },
    );
    await writeFile(
      join(cwd, "beachside"),
      `#!/bin/sh
test "$*" = "workflow inspect acme/web --json" || exit 2
test -z "$GH_TOKEN$GH_REPO$BEACHSIDE_TOKEN" && test "$BEACHSIDE_BROKER_ADMIN_KEY" = "fixture-admin" || exit 3
echo '${JSON.stringify({ ok: true, data })}'
`,
      { mode: 0o700 },
    );

    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--config=/dev/null",
        join(import.meta.dir, "preflight.ts"),
      ],
      {
        cwd,
        env: {
          PATH: cwd,
          HOME: cwd,
          GH_TOKEN: "fixture",
          GH_HOST: "elsewhere.invalid",
          GH_REPO: "wrong/repo",
          GIT_DIR: "/wrong",
          SSL_CERT_FILE: "/ca.pem",
          BEACHSIDE_BROKER_ADMIN_KEY: "fixture-admin",
        },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      repository: repo,
      github: "github-42",
      requirements: [],
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
