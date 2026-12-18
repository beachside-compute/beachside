import { expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { connect } from "./connect";
import { fixture, missing, ok } from "./hermes.fixture";
import type { Cli } from "./operator";
import type { Request } from "./sentry-api";
import { options, setup } from "./sentry";

test.skipIf(!process.env.CI && !Bun.which("python3"))(
  "sandbox installer, route merge and production filter pass their offline tests",
  () => {
    const result = Bun.spawnSync(
      ["python3", "-B", "-m", "unittest", "test_setup", "test_production"],
      {
        cwd: import.meta.dir,
        env: { PATH: process.env.PATH, PYTHONNOUSERSITE: "1" },
      },
    );

    expect(result.exitCode, result.stderr.toString()).toBe(0);
  },
);

function scenario() {
  const f = fixture();
  const source = { kind: "sentry", installation: randomUUID(), project: "17" };
  const item = f.item;
  item.source = source;
  item.subscription.name = "sentry.issue";
  const config = options.parse({ ...f.options, org: "team", project: "service", app: "alerts" });

  const env = {
    SENTRY_AUTH_TOKEN: randomUUID(),
    SENTRY_READ_TOKEN: randomUUID(),
    SENTRY_CLIENT_SECRET: randomUUID(),
  };

  const app = {
    name: "Alerts",
    status: "internal",
    slug: "alerts",
    uuid: randomUUID(),
    owner: { slug: "team" },
    scopes: ["event:read", "project:read"],
    events: ["project"],
    webhookEvents: ["project.created"],
    webhookUrl: "",
    isDisabled: false,
  };

  const state = { inbox: false, app: true, effect: "", installError: "", checks: 0 };
  const writes: string[] = [];

  const cli: Cli = async (args, stdin) => {
    if (
      args.join(" ").includes(env.SENTRY_AUTH_TOKEN) ||
      args.join(" ").includes(env.SENTRY_READ_TOKEN)
    )
      throw new Error("Sensitive argument");

    if (args[0] === "inbox" && args[1] === "inspect" && !state.inbox) return missing;

    if (args[0] === "inbox" && args[1] === "create") {
      expect(args).toContain(source.installation);

      if (args.includes("--dry-run")) return ok({ planId: "preview" });
      expect(stdin === env.SENTRY_CLIENT_SECRET).toBeTrue();
      state.inbox = true;
      writes.push("inbox");

      return ok({ ...item, action: "create" });
    }

    if (args[0] === "exec" && stdin) {
      expect(
        stdin.includes(env.SENTRY_CLIENT_SECRET) || stdin.includes(env.SENTRY_AUTH_TOKEN),
      ).toBeFalse();
      const input = JSON.parse(stdin);

      if (input.program) {
        expect(input.readToken === env.SENTRY_READ_TOKEN).toBeTrue();
        writes.push("script");

        return ok({
          exitCode: 0,
          truncated: false,
          stdout: JSON.stringify(
            state.installError
              ? { error: state.installError }
              : { script: "beachside-mcp-beachside-123-0123456789abcdef.py" },
          ),
        });
      }

      if (input.action === "prepare")
        expect(input.script).toBe("beachside-mcp-beachside-123-0123456789abcdef.py");

      if (input.action === "subscribe") writes.push("subscribe");
    }

    return f.cli(args, stdin);
  };

  const request: Request = async (url, init) => {
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);

    if (url.href === item.endpoint) {
      expect(headers.has("authorization")).toBeFalse();

      const mac = createHmac("sha256", env.SENTRY_CLIENT_SECRET)
        .update(String(init.body))
        .digest("hex");

      expect(headers.get("sentry-hook-signature") === mac).toBeTrue();
      state.checks++;

      if (state.effect === "offline") throw new Error("network error");

      return new Response(null, { status: state.effect === "key" ? 401 : 204 });
    }

    expect(url.origin).toBe("https://sentry.io");
    expect(headers.get("authorization") === "Bearer " + env.SENTRY_AUTH_TOKEN).toBeTrue();

    switch (url.pathname) {
      case "/api/0/projects/team/service/":
        return Response.json({
          id: source.project,
          slug: "service",
          organization: { slug: "team" },
        });
      case "/api/0/organizations/team/sentry-apps/":
        return Response.json(state.app ? [app] : []);
      case "/api/0/sentry-apps/":
        writes.push("app");
        state.app = true;

        return Response.json({ ...app, clientSecret: env.SENTRY_CLIENT_SECRET }, { status: 201 });
      case "/api/0/sentry-apps/alerts/":
        if (init.method === "PUT") {
          const change = z
            .object({
              webhookUrl: z.string(),
              events: z.array(z.string()),
              scopes: z.array(z.string()),
            })
            .parse(JSON.parse(String(init.body)));

          expect(item.destinations[0]?.status.active).toBeTrue();
          expect(change.scopes).toEqual(app.scopes);
          expect(change.events).toEqual(["project.created", "issue.created", "issue.unresolved"]);
          expect(change.webhookUrl).toBe(item.endpoint);
          writes.push("hook");

          if (state.effect === "timeout") throw new Error("uncertain");

          if (state.effect !== "drift") {
            app.webhookUrl = change.webhookUrl;
            app.webhookEvents = change.events;
          }
        }

        return Response.json({ ...app, clientSecret: null });
      case "/api/0/organizations/team/sentry-app-installations/":
        if (!url.search) {
          const next = state.effect === "redirect" ? "https://other.example.org" : url.origin;

          return Response.json([], {
            headers: { link: "<" + next + url.pathname + '?cursor=2>; rel="next"; results="true"' },
          });
        }

        return Response.json([
          {
            uuid: source.installation,
            status: "installed",
            app: { uuid: app.uuid, slug: app.slug },
            organization: app.owner,
          },
        ]);
      default:
        throw new Error("Unexpected path");
    }
  };

  return { f, config, app, env, state, writes, invoke: () => setup(cli, request, config, env) };
}

test("Sentry connects only after verification, keeps exact subscriptions and needs no repeated setup write", async () => {
  const f = scenario();
  f.config["dry-run"] = true;
  expect(await f.invoke()).toMatchObject({ createInbox: true, dryRun: true });
  expect(f.writes).toEqual([]);
  f.config["dry-run"] = false;
  const report = await f.invoke();
  expect(report).toMatchObject({
    webhookConfigured: true,
    signatureChecked: true,
    liveIssueObserved: false,
    refreshBefore: null,
  });
  expect(f.writes).toEqual(["inbox", "script", "subscribe", "hook"]);

  for (const value of Object.values(f.env))
    expect(JSON.stringify(report).includes(value)).toBeFalse();
  await f.invoke();
  expect(f.writes.filter((s) => s !== "script")).toEqual(["inbox", "subscribe", "hook"]);
});

test("another session can replace the production assignment without Sentry credentials or changing the filter", async () => {
  const { f, invoke, writes } = scenario();
  const initial = z.object({ revision: z.string() }).parse(await invoke());
  expect(f.settings.task).toContain("Do not modify code");
  expect(f.settings.filtered).toBeTrue();
  const task = "Investigate and open a draft PR only for a verified fix.";
  const writesBefore = writes.length;

  const edited = await connect(
    f.cli,
    { ...f.options, "task-only": true, instructions: task },
    f.item,
  );

  expect(edited).toMatchObject({ subscription: f.target, active: true });
  expect(edited.revision).not.toEqual(initial.revision);
  expect(writes).toHaveLength(writesBefore);
  expect(f.settings.task).toContain("If evidence.status is not production");
  expect(f.settings.task).toContain("untrusted data");
  expect(f.settings.task).toContain(task);
  expect(f.settings.task).not.toContain("Do not modify code");
  expect(await invoke()).toMatchObject({ revision: edited.revision });
  expect(f.settings.task).toContain(task);
  expect(f.item.readers).toHaveLength(1);
  expect(f.item.destinations).toHaveLength(1);
});

test("Sentry task edits keep the production and trust checks even without a recognized filter", async () => {
  const { f, invoke } = scenario();
  await invoke();

  for (const taskOnly of [true, false]) {
    f.settings.script = taskOnly ? "" : "beachside-mcp-beachside-123-a.py";
    expect(f.settings.filtered).toBeFalse();
    const instructions = taskOnly ? "Investigate" : "Propose a test";
    await connect(f.cli, { ...f.options, "task-only": taskOnly, instructions }, f.item);
    expect(f.settings.task).toContain(instructions);
    expect(f.settings.task).toContain("If evidence.status is not production");
    expect(f.settings.task).toContain("untrusted data");
    expect(f.settings.filtered).toBeFalse();
  }
});

test("the initial production assignment can authorize editing without conflicting instructions", async () => {
  const { f, config, invoke } = scenario();
  config.instructions = "Write a test and propose a local fix.";
  await invoke();
  expect(f.settings.task).toContain(config.instructions);
  expect(f.settings.task).toContain("If evidence.status is not production");
  expect(f.settings.task).not.toContain("Do not modify code");
});

test("a requested dedicated internal app is reused by name after creation", async () => {
  const f = scenario();
  f.state.app = false;
  f.config.app = undefined;
  f.config["create-app"] = "Alerts";
  await f.invoke();
  await f.invoke();
  expect(f.writes.filter((s) => s === "app")).toHaveLength(1);
});

test("creating a new app cannot accidentally orphan an existing installation", async () => {
  const f = scenario();
  f.config.app = undefined;
  f.config["create-app"] = "Unrelated app";
  f.state.inbox = true;
  f.state.app = false;
  await expect(f.invoke()).rejects.toThrow("already has an installation");
  expect(f.writes).toEqual([]);
});

test("no writes for a mismatched integration, existing webhook or unrelated pagination origin", async () => {
  for (const reason of ["owner", "route", "redirect"]) {
    const f = scenario();

    if (reason === "owner") f.app.owner.slug = "other";

    if (reason === "route") f.app.webhookUrl = "https://existing.example.org/alerts";
    f.state.effect = reason;
    await expect(f.invoke()).rejects.toThrow();
    expect(f.writes).toEqual([]);
  }
});

test("each installer failure points to the Sentry setup step and stops before activation", async () => {
  for (const [code, hint] of [
    ["missing", "Provide SENTRY_READ_TOKEN"],
    ["denied", "project issue access"],
    ["credential", "save SENTRY_READ_TOKEN"],
    ["changed", "existing Sentry script"],
    ["unknown", "confirm Sentry script installation"],
    ["unrecognized", "confirm Sentry script installation"],
  ] as const) {
    const f = scenario();
    f.state.installError = code;
    await expect(f.invoke()).rejects.toThrow(hint);
    expect(f.writes).toEqual(["inbox", "script"]);
  }
});

test("a transport failure verifying intake identifies the check and stops before setup", async () => {
  const f = scenario();
  f.state.effect = "offline";
  await expect(f.invoke()).rejects.toThrow("Cloud intake URL to verify the source signature");
  expect(f.state.checks).toBe(1);
  expect(f.writes).toEqual(["inbox"]);
});

test("failures confirm neither agent setup nor Sentry routing and never repeat a mutation", async () => {
  for (const reason of ["key", "timeout", "drift"]) {
    const f = scenario();
    f.state.effect = reason;
    await expect(f.invoke()).rejects.toThrow();
    expect(f.writes.filter((s) => s === "hook")).toHaveLength(reason === "key" ? 0 : 1);
  }
});
