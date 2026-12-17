import { createHmac } from "node:crypto";
import { z } from "zod";
import { decode, SetupError } from "./operator";

export const slug = z.string().regex(/^[a-z0-9_-]+$/i);
const numeric = z.string().regex(/^[1-9]\d{0,19}$/);
export const host = z.enum(["sentry.io", "us.sentry.io", "de.sentry.io"]).default("sentry.io");
const project = z.object({ id: numeric, slug, organization: z.object({ slug }) });

const app = z.object({
  uuid: z.uuid(),
  name: z.string().min(1),
  slug,
  status: z.literal("internal"),
  owner: z.object({ slug }),
  isDisabled: z.boolean().optional(),
  scopes: z.array(z.string()),
  events: z.array(z.string()),
  webhookEvents: z.array(z.string()).optional(),
  webhookUrl: z.string().nullish(),
  clientSecret: z.string().nullish(),
});

type App = z.infer<typeof app>;

const installation = z.object({
  app: z.object({ slug, uuid: z.string() }),
  organization: z.object({ slug }),
  status: z.string(),
  uuid: z.string(),
});

const listed = z.object({ name: z.string(), slug });
const issueEvents = ["issue.created", "issue.unresolved"];

function subscribed(app: App) {
  const enabled = app.webhookEvents ?? app.events;

  return enabled.includes("issue") || issueEvents.every((e) => enabled.includes(e));
}

export type Request = (url: URL, init: RequestInit) => Promise<Response>;

type Settings = {
  host: z.infer<typeof host>;
  org: string;
  project: string;
  app?: string;
  "create-app"?: string;
};

type Secret = { admin: string; signing?: string };

const upstream =
  "Sentry did not confirm the requested resource. Inspect the project and integration before retrying.";

export async function discover(
  options: Settings,
  secret: Secret,
  request: Request,
  dryRun: boolean,
  existingInbox: boolean,
) {
  const { org } = options;
  const origin = "https://" + options.host;
  const prefix = "/api/0/organizations/" + org + "/";
  const apps = "/api/0/sentry-apps/";

  async function read<T>(
    path: string,
    schema: z.ZodType<T>,
    write?: { method: "POST" | "PUT"; body: string },
  ) {
    const url = new URL(path, origin);

    const unknown = write
      ? "Sentry change unconfirmed. Inspect the integration before retrying."
      : upstream;

    let response;

    try {
      response = await request(url, {
        method: write?.method ?? "GET",
        body: write?.body,
        redirect: "error",
        headers: { authorization: "Bearer " + secret.admin, "content-type": "application/json" },
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new SetupError(unknown);
    }

    if ([401, 403].includes(response.status))
      throw new SetupError(
        "Sentry denied access. Check the project, organization and integration permissions.",
      );

    if (response.status !== (write?.method === "POST" ? 201 : 200)) throw new SetupError(unknown);

    return {
      data: decode(schema, await response.text(), unknown),
      link: response.headers.get("link"),
    };
  }

  async function find<T>(path: string, schema: z.ZodType<T>, matches: (row: T) => boolean) {
    let page = path;
    const seen = new Set<string>();
    let match: T | undefined;

    while (page) {
      if (seen.has(page)) throw new SetupError(upstream);
      seen.add(page);
      const { data, link } = await read(page, z.array(schema));

      for (const row of data.filter(matches)) {
        if (match)
          throw new SetupError("Multiple Sentry resources match. Select the integration by slug.");
        match = row;
      }

      const next = link
        ?.split(/,\s*(?=<)/)
        .find((l) => /rel="next"/.test(l) && /results="true"/.test(l));

      if (!next) break;
      const raw = next.match(/<([^>]+)>/)?.[1];

      if (!raw) throw new SetupError(upstream);
      const url = new URL(raw, origin);

      if (
        url.origin !== origin ||
        url.pathname !== path ||
        url.username ||
        url.password ||
        url.hash
      )
        throw new SetupError(upstream);
      page = path + url.search;
    }

    return match;
  }

  const { data: target } = await read(
    "/api/0/projects/" + org + "/" + options.project + "/",
    project,
  );

  if (target.slug !== options.project || target.organization.slug !== org)
    throw new SetupError(upstream);
  let appSlug = options.app;
  let created: App | undefined;

  if (!appSlug) {
    const name = options["create-app"];

    if (!name)
      throw new SetupError(
        "Select the internal integration with --app or provision one with --create-app.",
      );
    const existing = await find(prefix + "sentry-apps/", listed, (entry) => entry.name === name);
    appSlug = existing?.slug;

    if (!appSlug) {
      if (existingInbox)
        throw new SetupError(
          "This inbox already has an installation. Select its integration by slug.",
        );

      if (dryRun) return { project: target.id, create: name };
      created = (
        await read(apps, app, {
          method: "POST",
          body: JSON.stringify({
            organization: org,
            name,
            isInternal: true,
            scopes: ["event:read"],
            events: [],
          }),
        })
      ).data;

      if (created.name !== name || created.owner.slug !== org) throw new SetupError(upstream);
      appSlug = created.slug;
    }
  }

  const path = apps + appSlug + "/";

  async function check() {
    const { data } = await read(path, app);

    if (
      data.slug !== appSlug ||
      data.owner.slug !== org ||
      data.isDisabled ||
      !data.scopes.includes("event:read")
    )
      throw new SetupError(
        "Check the internal integration owner, enabled status and event:read permission.",
      );

    return data;
  }

  const original = await check();

  if (created && created.uuid !== original.uuid) throw new SetupError(upstream);

  const installed = await find(
    prefix + "sentry-app-installations/",
    installation,
    (row) =>
      row.app.uuid === original.uuid &&
      row.app.slug === appSlug &&
      row.organization.slug === org &&
      row.status === "installed",
  );

  if (!installed || !z.uuid().safeParse(installed.uuid).success)
    throw new SetupError("Sentry did not confirm the active installation for this organization.");
  const fromApi = created?.clientSecret ?? original.clientSecret;
  const visible = fromApi && !fromApi.includes("*") ? fromApi : undefined;
  const key = visible ?? secret.signing;

  if (
    key &&
    (!/^[!-~]{16,512}$/.test(key) ||
      key === secret.admin ||
      (secret.signing && secret.signing !== key))
  )
    throw new SetupError(
      "Check the dedicated integration signing credential in SENTRY_CLIENT_SECRET.",
    );
  const scope = { org, project: target.id, app: original.slug, installation: installed.uuid };

  return {
    ...scope,
    signing: key,
    endpoint: original.webhookUrl,
    subscribed: subscribed(original),
    async attach(endpoint: string) {
      const current = await check();

      if (current.uuid !== original.uuid || (current.webhookUrl && current.webhookUrl !== endpoint))
        throw new SetupError(
          "The Sentry integration changed or serves another webhook. Its existing destination was preserved.",
        );

      if (current.webhookUrl === endpoint && subscribed(current)) return;
      const events = current.webhookEvents ?? current.events;
      const desired = events.includes("issue") ? events : [...new Set([...events, ...issueEvents])];

      const { data } = await read(path, app, {
        method: "PUT",
        body: JSON.stringify({
          name: current.name,
          scopes: current.scopes,
          events: desired,
          webhookUrl: endpoint,
        }),
      });

      const saved = await check();

      for (const value of [data, saved]) {
        if (
          value.uuid !== original.uuid ||
          value.owner.slug !== org ||
          value.slug !== original.slug ||
          value.webhookUrl !== endpoint ||
          !subscribed(value) ||
          value.isDisabled ||
          !current.scopes.every((s) => value.scopes.includes(s)) ||
          !events.every((e) =>
            (current.webhookEvents ? value.webhookEvents : value.events)?.includes(e),
          )
        )
          throw new SetupError(upstream);
      }
    },
  };
}

export async function verifyHook(endpoint: string, key: string, request: Request) {
  // Cloud authenticates before ignoring actions that cannot open an incident.
  const body = JSON.stringify({ action: "beachside-verification" });

  let response;

  try {
    response = await request(new URL(endpoint), {
      method: "POST",
      body,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        "content-type": "application/json",
        "sentry-hook-resource": "issue",
        "sentry-hook-signature": createHmac("sha256", key).update(body).digest("hex"),
      },
    });
  } catch {
    throw new SetupError(
      "Could not reach the Cloud intake URL to verify the source signature. Check connectivity and retry.",
    );
  }

  if (response.status !== 204)
    throw new SetupError(
      "Cloud did not confirm the source signature. Check the signing credential.",
    );
}
