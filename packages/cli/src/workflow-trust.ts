import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { CredentialBrokerError, type BrokerWorkflowInput } from "@beachside/credential-client";
import { z } from "zod";
import type { Flags } from "./commands";
import { CliError, usage } from "./output";
import type { Session } from "./session";
import { workflowError } from "./workflow-error";
import type { WorkflowAccess, WorkflowPolicy } from "./workflow";

const repoResponse = z.object({
  id: z.int().positive(),
  owner: z.object({ id: z.int().positive() }),
  full_name: z.string(),
  default_branch: z
    .string()
    .min(1)
    .max(189)
    .regex(/^[^\s*?[\]~^:\\]+$/),
});

const events = z.enum([
  "issues",
  "pull_request_target",
  "push",
  "schedule",
  "workflow_dispatch",
  "workflow_run",
]);

const presets = z.enum(["pr-review", "read-only"]);

async function githubRepository(session: Session, repository: string) {
  const allowed = new Set([
    "HOME",
    "PATH",
    "XDG_CONFIG_HOME",
    "GH_CONFIG_DIR",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "APPDATA",
    "LOCALAPPDATA",
    "USERPROFILE",
    "SYSTEMROOT",
    "PATHEXT",
    "TEMP",
    "TMP",
  ]);

  const env = Object.fromEntries(
    Object.entries(session.ctx.env).filter(([key]) => allowed.has(key.toUpperCase())),
  );

  try {
    const { stdout } = await promisify(execFile)(
      "gh",
      ["api", "--hostname", "github.com", `repos/${repository}`],
      {
        env: { ...env, GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" },
        cwd: session.ctx.cwd,
        signal: session.ctx.signal,
        timeout: 15_000,
      },
    );

    const repo = repoResponse.parse(JSON.parse(stdout));

    if (repo.full_name.toLowerCase() === repository.toLowerCase()) return repo;
  } catch {
    if (session.ctx.signal.aborted) throw new CliError("INTERRUPTED", "Interrupted");
  }

  throw new CliError(
    "UNAVAILABLE",
    "Could not verify the repository and default branch on GitHub",
    "check `gh auth status` and use the current owner/repo name",
  );
}

export function samePolicy(actual: WorkflowPolicy, desired: BrokerWorkflowInput) {
  return (
    actual.workflowRef === desired.workflowRef &&
    actual.repository === desired.repository &&
    (actual.repositoryId === undefined || actual.repositoryId === desired.repositoryId) &&
    (actual.repositoryOwnerId === undefined ||
      actual.repositoryOwnerId === desired.repositoryOwnerId) &&
    actual.ref === desired.ref &&
    actual.event === desired.event &&
    !actual.jobWorkflowRef &&
    (actual.githubAccess ?? "pr-review") === (desired.githubAccess ?? "pr-review") &&
    !actual.allRepositories &&
    actual.integrations.length === desired.integrations.length &&
    desired.integrations.every((id) => actual.integrations.includes(id))
  );
}

export function unknownWrite(workflow: BrokerWorkflowInput) {
  return new CliError(
    "OUTCOME_UNKNOWN",
    `Could not confirm trust for ${workflow.workflowRef} (${workflow.event})`,
    `run \`beachside workflow inspect ${workflow.repository} --json\` before making any further change`,
  );
}

async function apply(
  access: WorkflowAccess,
  workflow: BrokerWorkflowInput,
  file: string,
  audience: string,
) {
  try {
    await access.add(workflow, file, audience);
  } catch (cause) {
    if (cause instanceof CliError && cause.code !== "UNAVAILABLE" && cause.code !== "INTERRUPTED")
      throw cause;

    if (cause instanceof CredentialBrokerError) {
      const error = workflowError(cause.code);

      if (error && error.code !== "INTERRUPTED") throw error;

      if (["UNAUTHENTICATED", "FORBIDDEN", "CONFLICT", "INVALID_ARGUMENT"].includes(cause.code))
        throw new CliError(
          cause.code,
          "The broker refused the workflow change",
          "check the broker's admin key, integrations and OIDC audience",
        );
    }

    throw unknownWrite(workflow);
  }
}

export async function trustWorkflow(
  session: Session,
  flags: Flags,
  access: WorkflowAccess,
  file: string | undefined,
): Promise<number> {
  const { data, actor, etag, supportsCreateFor } = access;
  const { broker, org } = data;

  const event = events.safeParse(flags.string("event"));
  const integrations = flags.strings("integration").sort();
  const githubAccess = presets.optional().safeParse(flags.string("github-access"));
  const audience = flags.string("audience") ?? broker.audience;
  const approved = flags.string("apply");

  if (etag === null)
    throw new CliError(
      "UNAVAILABLE",
      "The deployment returned an unusable workflow version",
      "use `beachside workflow inspect` to read the rules and check the deployment before creating trust",
    );

  if ((broker.kind === "self-hosted" || etag || supportsCreateFor) && !access.identitiesVerified)
    throw new CliError(
      "UNAVAILABLE",
      "The broker did not identify the repository and owner for every matching rule",
      "inspect the existing trust with the broker administrator before changing it",
    );

  if (!file || !/^[\w.-]+\.ya?ml$/.test(file))
    throw usage("Pass the file name in .github/workflows, such as pr-review.yml");

  if (!event.success) throw usage(`--event takes one of ${events.options.join(", ")}`);

  if (broker.kind === "cloud" && flags.has("audience"))
    throw usage("Cloud supplies the workflow audience. Omit --audience.");

  if (
    !integrations.length ||
    integrations.length > 16 ||
    new Set(integrations).size !== integrations.length
  )
    throw usage("Pass --integration once per integration, up to 16 unique IDs");

  if (
    !audience ||
    !/^[!-~]{1,256}$/.test(audience) ||
    (broker.audience && audience !== broker.audience)
  )
    throw usage(
      "Use the configured broker audience or set --audience for the first self-hosted workflow",
    );

  const github = integrations.filter((id) => data.github.includes(id));

  if (
    !githubAccess.success ||
    github.length > 1 ||
    Boolean(github.length) !== Boolean(githubAccess.data)
  )
    throw usage(
      "Use --github-access read-only or pr-review with exactly one eligible GitHub connection",
      "check the GitHub App installation and connection IDs with `beachside workflow inspect`",
    );

  if (github[0] && data.githubPermissions) {
    const permissions = data.githubPermissions[github[0]];

    if (
      (permissions?.contents !== "read" && permissions?.contents !== "write") ||
      (githubAccess.data === "pr-review" && permissions.pull_requests !== "write")
    )
      throw new CliError(
        "FORBIDDEN",
        "The GitHub installation lacks permissions for the selected preset",
        githubAccess.data === "pr-review"
          ? "choose an installation with contents read and pull requests write"
          : "choose an installation with contents read",
      );
  }

  if (
    integrations.some(
      (id) => !github.includes(id) && !data.integrations.some((entry) => entry.id === id),
    )
  )
    throw new CliError(
      "NOT_FOUND",
      "An integration is missing, disabled or inaccessible",
      "check the selected broker and connection IDs with `beachside workflow inspect`",
    );

  const repo = await githubRepository(session, data.repository);
  const ref = `refs/heads/${repo.default_branch}`;
  const workflowRef = `${repo.full_name}/.github/workflows/${file}@${ref}`;

  const workflow: BrokerWorkflowInput = {
    repository: repo.full_name,
    repositoryId: String(repo.id),
    repositoryOwnerId: String(repo.owner.id),
    ref,
    workflowRef,
    event: event.data,
    integrations,
    ...(githubAccess.data && { githubAccess: githubAccess.data, allRepositories: false }),
  };

  const existing = data.workflows.filter(
    (rule) => rule.workflowRef === workflowRef && rule.event === workflow.event,
  );

  if (existing.length && (existing.length !== 1 || !samePolicy(existing[0]!, workflow)))
    throw new CliError(
      "CONFLICT",
      "This workflow already has different trust",
      "inspect the existing rule with the operator before changing it",
    );

  if (!existing.length && org && org.role !== "owner" && org.role !== "developer")
    throw new CliError(
      "FORBIDDEN",
      "Your role cannot add workflow trust",
      "ask a developer or owner of this org to add workflow trust",
    );

  const target = { org, broker: { ...broker, audience }, workflow };

  const planId = createHash("sha256")
    .update(JSON.stringify({ actor, target, etag, supportsCreateFor }))
    .digest("hex");

  const warnings: string[] = [];

  if (!existing.length && broker.kind === "cloud" && !supportsCreateFor)
    warnings.push(
      "This Cloud deployment cannot check repository IDs against your preview. If its receipt omits the IDs, the outcome will be unknown. Inspect before making another change.",
    );

  if (
    broker.kind === "cloud" &&
    existing.some((rule) => !rule.repositoryId || !rule.repositoryOwnerId)
  )
    warnings.push(
      "This Cloud deployment omits repository IDs. Verify ownership after transfers or renames.",
    );

  if (!existing.length && !etag)
    warnings.push(
      "This deployment has no conditional trust updates. Coordinate edits with other administrators.",
    );

  if (workflow.event === "issues")
    warnings.push(
      "This rule covers all issue actions for this workflow. Check the action, label and issue state in the workflow. In public repositories, restrict who can start paid runs (github.actor for the labeler).",
    );

  if (githubAccess.data === "pr-review")
    warnings.push(
      "The pr-review preset requests pull requests and issues write, plus contents and metadata read.",
    );

  if (broker.kind === "self-hosted") {
    if (github.length)
      warnings.push(
        "Verify the underlying GitHub token is scoped to this repository and the required permissions.",
      );

    if (broker.source === "deployment" && !existing.length)
      warnings.push(
        "Adding the first runtime rule copies the deployment policy. Future edits to BROKER_CONFIG workflows will no longer apply.",
      );
  }

  const action = existing.length ? "unchanged" : approved === undefined ? "create" : "created";

  if (action === "created") {
    if (approved !== planId)
      throw new CliError(
        "CONFLICT",
        "The workflow preview no longer matches",
        "preview again without --apply",
      );

    await apply(access, workflow, file, audience);
  }

  session.ctx.out.success(
    { ...target, action, warnings, ...(action === "create" && { planId }) },
    [
      `${action} ${workflowRef} (${event.data})`,
      `${org?.slug ?? "Self-hosted"} at ${broker.url}, audience ${audience}`,
      `Integrations: ${integrations.join(", ")}`,
      ...warnings,
      ...(action === "create" ? [`To add this rule, repeat with --apply ${planId}`] : []),
    ].join("\n"),
  );

  return 0;
}
