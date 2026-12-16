import { createCredentialBrokerAdmin, CredentialBrokerError } from "@beachside/credential-client";
import type { BrokerWorkflowInput } from "@beachside/credential-client";
import { z } from "zod";
import { brokerTarget } from "./broker";
import { fetchMe, signedIn, signInHint } from "./cloud-auth";
import { callCloud, parseBody } from "./cloud-http";
import type { Flags } from "./commands";
import { CliError, usage } from "./output";
import type { Session } from "./session";
import { workflowError } from "./workflow-error";
import { trustWorkflow, samePolicy, unknownWrite } from "./workflow-trust";

const repositoryName = z
  .string()
  .regex(/^[a-zA-Z0-9-]+\/[\w.-]+$/)
  .refine((name) => !/\/\.{1,2}$/.test(name));

const integrationId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const githubId = z.string().regex(/^[1-9]\d*$/);
const audience = z.string().regex(/^[!-~]{1,256}$/);

const policy = z.object({
  repository: repositoryName,
  repositoryId: z.string().optional(),
  repositoryOwnerId: z.string().optional(),
  ref: z.string().min(1),
  workflowRef: z.string().min(1),
  jobWorkflowRef: z.string().optional(),
  event: z.string().min(1),
  integrations: z.array(integrationId),
  githubAccess: z.enum(["read-only", "pr-review", "write"]).optional(),
  allRepositories: z.boolean().optional(),
});

const brokerPolicy = policy.extend({ repositoryId: githubId, repositoryOwnerId: githubId });

const installation = z.object({
  installationId: z.int().positive(),
  accountLogin: z.string(),
  suspended: z.boolean(),
  integrationId: integrationId.nullable(),
  repositorySelection: z.enum(["all", "selected"]),
  repositories: z.array(z.string()),
  permissions: z.record(z.string(), z.string()),
});

const brokerOrigin = z
  .url({ protocol: /^https$/ })
  .refine((value) => new URL(value).origin === value.replace(/\/$/, ""))
  .transform((value) => new URL(value).origin);

const brokerStatus = z.object({ status: z.string(), url: brokerOrigin.nullable() });
const connection = z.object({ id: integrationId, kind: z.string(), enabled: z.boolean() });

function workflowTag(response: Response) {
  const tag = response.headers.get("etag");

  if (tag === null) return;

  return /^"[\x21\x23-\x7e\x80-\xff]+"$/.test(tag) ? tag : null;
}

function matchingPolicies(repository: string, policies: z.infer<typeof policy>[]) {
  return policies.filter((rule) => rule.repository.toLowerCase() === repository.toLowerCase());
}

async function hosted(session: Session, repository: string) {
  if (session.ctx.env.BEACHSIDE_TOKEN?.trim())
    throw new CliError(
      "UNAUTHENTICATED",
      "Workflow management needs a personal Beachside Cloud sign-in",
      "unset BEACHSIDE_TOKEN and run `beachside login`",
    );

  const { url, token, config } = await signedIn(session);

  if (/^(bst|bsw|bsi)_/.test(token))
    throw new CliError("UNAUTHENTICATED", "A machine token cannot manage workflows", signInHint);

  const me = await fetchMe(session, url, token);
  const org = me.orgs.find((entry) => entry.id === config.org);

  if (!org)
    throw new CliError(
      "NOT_FOUND",
      "The selected org is missing or you are no longer a member",
      "choose an org with `beachside org use <slug>`",
    );

  const { id, slug, role } = org;
  const path = `/api/orgs/${encodeURIComponent(id)}`;
  let etag: string | null | undefined;

  async function get<T>(route: string, schema: z.ZodType<T>): Promise<T> {
    const response = await callCloud(session, url, `${path}/${route}`, {
      token,
      timeoutMs: 15_000,
    });

    if (response.status === 401)
      throw new CliError("UNAUTHENTICATED", "Your Cloud sign-in has expired", signInHint);

    if (response.status === 403)
      throw new CliError(
        "FORBIDDEN",
        "Cloud denied access to this org's workflow settings",
        "check your org and role with `beachside whoami`",
      );

    if (!response.ok)
      throw (
        workflowError(response.status) ??
        new CliError(
          "UNAVAILABLE",
          `Could not verify ${route} for the selected org (HTTP ${response.status})`,
          "check the org and its broker on the Credentials page",
        )
      );

    const parsed = await parseBody(response, schema);

    if (!parsed.success)
      throw new CliError(
        "UNAVAILABLE",
        `Beachside Cloud returned an unexpected ${route} response`,
        "check the CLI version and selected Cloud deployment",
      );

    if (route === "workflows") etag = workflowTag(response);

    return parsed.data;
  }

  const orgId = z.literal(id);
  const managed = z.boolean();

  const broker = await get("broker", brokerStatus);

  if (broker.status !== "active" || !broker.url)
    throw new CliError(
      "UNAVAILABLE",
      "The org's broker is not active or returned an invalid origin",
      "check the broker on the Credentials page",
    );

  const [keys, github, trust] = await Promise.all([
    get("integrations", z.object({ orgId, managed, integrations: z.array(connection) })),
    get(
      "github",
      z.object({ orgId, available: z.boolean(), installations: z.array(installation) }),
    ),
    get(
      "workflows",
      z.object({
        orgId,
        managed,
        audience,
        workflows: z.array(policy),
        supportsCreateFor: z.boolean().optional(),
      }),
    ),
  ]);

  if (!keys.managed || !trust.managed)
    throw new CliError(
      "FORBIDDEN",
      "Cloud cannot manage this broker",
      "use a self-hosted broker with --broker <name> and its admin key",
    );

  const supportsCreateFor = trust.supportsCreateFor === true;
  const [owner] = repository.toLowerCase().split("/");

  const githubPermissions = Object.fromEntries(
    github.installations.flatMap((app) => {
      const covers =
        app.repositorySelection === "all" ||
        app.repositories.some((name) => name.toLowerCase() === repository.toLowerCase());

      return github.available &&
        !app.suspended &&
        app.accountLogin.toLowerCase() === owner &&
        covers &&
        app.integrationId === `github-${app.installationId}`
        ? [[app.integrationId, app.permissions] as const]
        : [];
    }),
  );

  const data = {
    repository,
    org: { id, slug, role },
    broker: { kind: "cloud" as const, url: broker.url, audience: trust.audience },
    github: Object.keys(githubPermissions),
    githubPermissions,
    integrations: keys.integrations.flatMap(({ id, kind, enabled }) =>
      enabled && kind !== "github" ? [{ id, kind }] : [],
    ),
    workflows: matchingPolicies(repository, trust.workflows),
  };

  return {
    data,
    actor: me.user.id,
    etag,
    supportsCreateFor,
    identitiesVerified: data.workflows.every((rule) => brokerPolicy.safeParse(rule).success),
    async add(workflow: BrokerWorkflowInput, file: string) {
      const {
        repository,
        ref: branch,
        event,
        integrations,
        githubAccess,
        allRepositories,
      } = workflow;

      const response = await callCloud(session, url, `${path}/workflows`, {
        token,
        method: "POST",
        timeoutMs: 15_000,
        headers: etag ? { "if-match": etag } : undefined,
        body: {
          repository,
          file,
          branch,
          event,
          integrations,
          githubAccess,
          allRepositories,
          ...(supportsCreateFor && {
            createFor: {
              repositoryId: workflow.repositoryId,
              repositoryOwnerId: workflow.repositoryOwnerId,
            },
          }),
        },
      });

      if (response.status === 401)
        throw new CliError("UNAUTHENTICATED", "Your Cloud sign-in has expired", signInHint);

      if (response.status === 403)
        throw new CliError(
          "FORBIDDEN",
          "Cloud refused the trust change",
          "ask a developer or owner of this org to add workflow trust",
        );

      if (response.status >= 400 && response.status < 500 && response.status !== 408)
        throw (
          workflowError(response.status) ??
          new CliError(
            "CONFLICT",
            `Cloud refused the trust change (HTTP ${response.status})`,
            "inspect this repository's connections and workflow trust again",
          )
        );

      const result = await parseBody(response, brokerPolicy);

      if (response.status !== 201 || !result.success || !samePolicy(result.data, workflow))
        throw unknownWrite(workflow);
    },
  };
}

async function inspect(session: Session, repository: string, chosen?: string) {
  const target = await brokerTarget(session, chosen);

  if (target.kind === "cloud") return hosted(session, repository);

  const apiKey = await target.adminKey();

  if (!apiKey)
    throw new CliError(
      "UNAUTHENTICATED",
      "Inspecting self-hosted workflow trust needs a broker admin key",
      target.name
        ? `configure brokers.${target.name}.adminKey in beachside.json or set BEACHSIDE_BROKER_ADMIN_KEY on the operator machine`
        : "set BEACHSIDE_BROKER_ADMIN_KEY on the operator machine",
    );

  try {
    let etag: string | null | undefined;
    let refusal: CliError | undefined;

    const admin = createCredentialBrokerAdmin({
      url: target.url,
      apiKey,
      async fetch(request) {
        const rules = new URL(request.url).pathname === "/v1/admin/workflows";

        if (rules && request.method === "POST" && etag) request.headers.set("if-match", etag);
        const response = await fetch(request);

        if (rules && request.method === "GET") etag = workflowTag(response);

        if (rules && request.method === "POST") refusal = workflowError(response.status);

        return response;
      },
    });

    const options = { signal: session.ctx.signal };

    const [keys, trust] = await Promise.all([
      admin.integrations.list(options),
      admin.workflows.list(options),
    ]);

    const parsed = z
      .object({ audience: audience.nullable(), workflows: z.array(policy) })
      .safeParse(trust);

    if (!parsed.success)
      throw new CliError("UNAVAILABLE", "The broker returned invalid workflow settings");

    const usable = keys.filter((key) => key.enabled && key.issuable !== false);

    const data = {
      repository,
      org: null,
      broker: {
        kind: "self-hosted" as const,
        url: new URL(target.url).origin,
        audience: parsed.data.audience,
        source: trust.source,
      },
      githubPermissions: null,
      github: usable.flatMap(({ id, kind }) => (kind === "github" ? [id] : [])),
      integrations: usable.flatMap(({ id, kind }) => (kind !== "github" ? [{ id, kind }] : [])),
      workflows: matchingPolicies(repository, parsed.data.workflows),
    };

    return {
      data,
      actor: null,
      etag,
      supportsCreateFor: false,
      identitiesVerified: data.workflows.every((rule) => brokerPolicy.safeParse(rule).success),
      async add(workflow: BrokerWorkflowInput, _file: string, audience: string) {
        const updated = await admin.workflows
          .add(workflow, { ...options, audience })
          .catch((cause) => {
            throw refusal ?? cause;
          });

        const result = z.array(brokerPolicy).safeParse(updated.workflows);

        if (
          updated.audience !== audience ||
          !result.success ||
          !result.data.some((entry) => samePolicy(entry, workflow))
        )
          throw unknownWrite(workflow);
      },
    };
  } catch (cause) {
    if (!(cause instanceof CredentialBrokerError)) throw cause;

    throw (
      workflowError(cause.code) ??
      new CliError(
        cause.code,
        "Could not read the selected broker's workflow settings",
        "check the broker URL, admin key and workflow support",
      )
    );
  }
}

export type WorkflowAccess = Awaited<ReturnType<typeof inspect>>;

export type WorkflowPolicy = z.infer<typeof policy>;

export async function workflowCommand(session: Session, flags: Flags): Promise<number> {
  const [action, name, file, ...rest] = flags.positionals;
  const repository = repositoryName.safeParse(name);

  if (!repository.success || rest.length || (action !== "inspect" && action !== "trust"))
    throw usage(
      "Use `beachside workflow inspect <owner/repo>` or `beachside workflow trust <owner/repo> <file>`",
    );

  if (
    action === "inspect" &&
    (file !== undefined ||
      ["integration", "github-access", "event", "apply", "audience"].some((flag) =>
        flags.has(flag),
      ))
  )
    throw usage("Use `beachside workflow inspect <owner/repo> [--broker <name>]`");

  if (action === "trust" && session.ctx.env.GITHUB_ACTIONS === "true")
    throw new CliError(
      "FORBIDDEN",
      "Workflows cannot grant workflow trust",
      "run this command on the operator machine",
    );

  const access = await inspect(session, repository.data, flags.string("broker"));

  if (action === "trust") return trustWorkflow(session, flags, access, file);

  const { data } = access;

  const github = data.github.map((id) => {
    const permissions = data.githubPermissions?.[id];

    if (!permissions) return id;

    const access = Object.entries(permissions).map(([key, value]) => `${key} ${value}`);

    return `${id} (${access.join(", ") || "no recorded permissions"})`;
  });

  session.ctx.out.success(
    data,
    [
      `${data.repository} on ${data.broker.url}`,
      data.org ? `Org: ${data.org.slug} (${data.org.role})` : "Self-hosted broker",
      `Audience: ${data.broker.audience ?? "not configured"}`,
      `GitHub: ${github.join(", ") || "no linked connection"}`,
      `Integrations: ${data.integrations.map((entry) => `${entry.id} (${entry.kind})`).join(", ") || "none"}`,
      ...data.workflows.map(
        (rule) => `${rule.workflowRef} (${rule.event}): ${rule.integrations.join(", ")}`,
      ),
    ].join("\n"),
  );

  return 0;
}
