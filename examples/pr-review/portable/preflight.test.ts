import { expect, test } from "bun:test";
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
    connections?: typeof data;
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
