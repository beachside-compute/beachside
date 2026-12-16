import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import { z } from "zod";

const repository = z.object({
  nameWithOwner: z
    .string()
    .regex(/^[A-Za-z0-9-]+\/[\w.-]+$/)
    .refine((value) => !/\/\.{1,2}$/.test(value)),
  isInOrganization: z.boolean(),
});

const id = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

const connections = z.object({
  ok: z.literal(true),
  data: z.object({
    repository: z.string(),
    github: z.array(id),
    githubPermissions: z.record(id, z.record(z.string(), z.string())).nullish(),
    integrations: z.array(z.object({ id, kind: z.string() })),
  }),
});

function operatorEnvironment(command: string) {
  const env: NodeJS.ProcessEnv = { GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" };

  const system =
    /^(HOME|PATH|APPDATA|LOCALAPPDATA|USERPROFILE|SYSTEMROOT|PATHEXT|TEMP|TMP|XDG_CONFIG_HOME|HTTPS?_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i;

  const credentials =
    command === "gh"
      ? /^(GH_CONFIG_DIR|GH_TOKEN|GITHUB_TOKEN)$/i
      : /^(BEACHSIDE_.*|GITHUB_ACTIONS)$/i;

  for (const [key, value] of Object.entries(process.env)) {
    if (system.test(key) || credentials.test(key)) env[key] = value;
  }

  return env;
}

async function run(command: string, args: string[]) {
  const { stdout } = await promisify(execFile)(command, args, {
    timeout: 30_000,
    env: operatorEnvironment(command),
  });

  return stdout;
}

async function available(repo: z.infer<typeof repository>, execute: typeof run) {
  const scopes = repo.isInOrganization ? ["secrets", "organization-secrets"] : ["secrets"];
  let unknown = false;

  for (const scope of scopes) {
    try {
      const raw = await execute("gh", [
        "api",
        "--hostname",
        "github.com",
        "--paginate",
        "--slurp",
        `repos/${repo.nameWithOwner}/actions/${scope}?per_page=100`,
      ]);

      const pages = z
        .array(
          z.object({
            total_count: z.int().nonnegative(),
            secrets: z.array(z.object({ name: z.string() })),
          }),
        )
        .min(1)
        .parse(JSON.parse(raw));

      const names = pages.flatMap((page) => page.secrets.map((entry) => entry.name));

      if (names.includes("FREESTYLE_API_KEY")) return "present";

      if (pages.some((page) => page.total_count !== names.length)) unknown = true;
    } catch {
      unknown = true;
    }
  }

  return unknown ? "unverified" : "missing";
}

export async function preflight(args: string[], execute = run) {
  const { values } = parseArgs({
    args,
    options: {
      github: { type: "string" },
      openrouter: { type: "string" },
      broker: { type: "string" },
    },
  });

  const repo = repository.parse(
    JSON.parse(await execute("gh", ["repo", "view", "--json", "nameWithOwner,isInOrganization"])),
  );

  const inspect = ["workflow", "inspect", repo.nameWithOwner, "--json"];

  if (values.broker !== undefined) inspect.push("--broker", z.string().min(1).parse(values.broker));

  const { data } = connections.parse(JSON.parse(await execute("beachside", inspect)));

  if (data.repository !== repo.nameWithOwner) throw new Error("Unexpected repository");

  const requirements: string[] = [];

  function choose(kind: "github" | "openrouter", candidates: string[]) {
    const chosen = values[kind];

    if (chosen !== undefined && candidates.includes(chosen)) return chosen;

    if (chosen === undefined && candidates.length === 1) return candidates[0];

    if (chosen !== undefined || !candidates.length) requirements.push(`${kind}_unavailable`);
    else requirements.push(`${kind}_ambiguous`);

    return null;
  }

  const github = choose(
    "github",
    data.github.filter((id) => {
      if (!data.githubPermissions) return true;

      const permissions = data.githubPermissions[id];

      return (
        (permissions?.contents === "read" || permissions?.contents === "write") &&
        permissions.pull_requests === "write"
      );
    }),
  );

  const openrouter = choose(
    "openrouter",
    data.integrations.filter((item) => item.kind === "openrouter").map((item) => item.id),
  );

  const secret = await available(repo, execute);

  if (secret !== "present") requirements.push(`freestyle_secret_${secret}`);

  return { repository: data.repository, github, openrouter, secret, requirements };
}

if (import.meta.main) {
  try {
    const result = await preflight(process.argv.slice(2));
    console.log(JSON.stringify(result));

    if (result.requirements.length) process.exitCode = 2;
  } catch {
    console.error(
      "Could not inspect this checkout. Check gh repo view and beachside workflow inspect with the intended broker.",
    );
    process.exitCode = 1;
  }
}
