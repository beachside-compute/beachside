import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { identity, type Incident } from "./delivery";
import { investigator, settings, type Transport } from "./investigate";
import type { TestResult } from "./isolate";
import { AccessDenied } from "./queue";

const event: Incident = {
  installation: "48deda3f-f57a-452b-a313-620cd02e50a4",
  project: "1123",
  repositoryId: "314",
  environment: "production",
  issue: "413",
  observed: "2026-12-08T12:20:00.123Z",
  kind: "created",
};

const config = settings.parse({
  SENTRY_ORG: "acme",
  SENTRY_READ_TOKEN: "fixture-read",
  GITHUB_REPOSITORY: "acme/web",
  GITHUB_LOGIN: "custodian",
  GITHUB_TOKEN: "fixture-repo",
  OPENROUTER_API_KEY: "fixture-model",
  OPENROUTER_MODEL: "fixture/model",
});

const base = "a".repeat(40);
const tree = "b".repeat(40);
const updated = "c".repeat(40);
const commit = "d".repeat(40);
const script = 'export function label(item) { return item == null ? "unknown" : item.name; }';
const secret = "a private stack frame";

const proposal = {
  path: "src/label.mjs",
  before: 'item == null ? "unknown" : item.name',
  after: 'item?.name ?? ""',
  test: 'import test from "node:test"; import assert from "node:assert/strict"; import {label} from "../src/label.mjs"; test("absent",()=>assert.equal(label(null),""));',
};

const files = {
  [proposal.path]: script,
  "test/label.test.mjs":
    'import test from "node:test"; import assert from "node:assert/strict"; import {label} from "../src/label.mjs"; test("present",()=>assert.equal(label({name:"dock"}),"dock"));',
};

const blobs = Object.entries(files).map(([path, text]) => {
  const size = Buffer.byteLength(text);
  const sha = createHash("sha1").update(`blob ${size}\0${text}`).digest("hex");

  return { path, sha, size, type: "blob", mode: "100644", text };
});

type Options = {
  response?: number;
  project?: string;
  env?: string;
  date?: string;
  differentRepo?: boolean;
  changedBase?: boolean;
  loseAck?: boolean;
  hidden?: boolean;
  wrongSha?: boolean;
  changedAfterWrite?: boolean;
  denied?: boolean;
  unsafe?: boolean;
  mismatch?: boolean;
  tests?: TestResult[];
};

function fixture(options: Options = {}) {
  const writes: string[] = [];
  const attempts: string[] = [];
  const repo = { id: 314, full_name: "acme/web", default_branch: "main" };
  let prior: Response | null = null;
  let runs = 0;
  let marked = 0;
  let reads = 0;
  let proposals = 0;

  const send: Transport = async (url, init) => {
    const auth = new Headers(init.headers).get("authorization");
    expect(init.redirect).toBe("error");

    if (url.host === "sentry.io") {
      expect(auth).toBe("Bearer fixture-read");
      expect(url.searchParams.get("environment")).toBe(event.environment);
      expect(url.pathname).toContain("/issues/413/events/");
      attempts.push(url.pathname);

      return Response.json(
        {
          groupID: event.issue,
          projectID: options.project ?? event.project,
          dateCreated: options.date ?? event.observed,
          tags: [{ key: "environment", value: options.env ?? "production" }],
          metadata: {
            type: "TypeError",
            filename: proposal.path,
            function: "label",
            value: secret,
          },
          message: secret,
        },
        { status: options.response ?? 200 },
      );
    }

    if (url.host === "openrouter.ai") {
      proposals++;
      expect(auth).toBe("Bearer fixture-model");
      expect(init.body).not.toContain(secret);
      const prompt = JSON.parse(String(init.body)).messages[1].content;
      expect(JSON.parse(prompt).source).toEqual({ [proposal.path]: script });
      expect(init.body).not.toContain("fixture-repo");
      const value = options.unsafe ? { ...proposal, path: ".github/workflows/ci.yml" } : proposal;

      return Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
    }

    expect(url.origin).toBe("https://api.github.com");
    expect(auth).toBe("Bearer fixture-repo");
    expect(url.pathname.startsWith("/repos/acme/web")).toBe(true);
    const path = url.pathname.slice("/repos/acme/web".length);

    if (options.denied) return new Response(null, { status: 403 });

    if (init.method === "POST") {
      expect(marked).toBe(1);
      writes.push(path);
      const body = JSON.parse(String(init.body));
      expect(init.body).not.toContain(secret);

      if (path === "/git/trees") {
        expect(body.base_tree).toBe(tree);
        expect(body.tree.map((file: { path: string }) => file.path)).toEqual([
          proposal.path,
          `test/beachside-${identity(event).slice(0, 12)}.test.mjs`,
        ]);

        return Response.json({ sha: updated }, { status: 201 });
      }

      if (path === "/git/commits") {
        expect(body.parents).toEqual([base]);

        return Response.json(
          { sha: commit, tree: { sha: body.tree }, parents: [{ sha: base }] },
          { status: 201 },
        );
      }

      if (path === "/git/refs")
        return Response.json({ ref: body.ref, object: { sha: body.sha } }, { status: 201 });

      if (path === "/pulls") {
        expect(body.draft).toBe(true);
        expect(body.base).toBe("main");
        prior = Response.json([
          {
            number: 81,
            body: body.body,
            state: "open",
            draft: true,
            user: { login: config.GITHUB_LOGIN },
            head: { ref: body.head, repo, sha: options.wrongSha ? base : commit },
            base: { ref: "main", repo, sha: options.changedAfterWrite ? updated : base },
          },
        ]);

        if (options.loseAck) throw new Error("reply lost");

        return Response.json({ number: 81 }, { status: 201 });
      }
    }

    if (path === "") return Response.json(options.differentRepo ? { ...repo, id: 315 } : repo);

    if (path === "/pulls") return prior && !options.hidden ? prior.clone() : Response.json([]);

    if (path === "/git/ref/heads/main") {
      reads++;

      return Response.json({
        ref: "refs/heads/main",
        object: { sha: reads > 1 && options.changedBase ? commit : base },
      });
    }

    if (path.startsWith("/git/ref/heads/")) return new Response(null, { status: 404 });

    if (path === `/git/commits/${base}`)
      return Response.json({ sha: base, tree: { sha: tree }, parents: [] });

    if (path === `/git/trees/${tree}`)
      return Response.json({ sha: tree, tree: blobs, truncated: false });
    const blob = blobs.find((b) => path === `/git/blobs/${b.sha}`);

    if (blob)
      return Response.json({
        sha: blob.sha,
        encoding: "base64",
        content: Buffer.from(options.mismatch ? "wrong" : blob.text).toString("base64"),
      });
    throw new Error("Unexpected request");
  };

  const checks: TestResult[] = options.tests ?? ["assertion-failed", "passed", "passed"];

  const agent = investigator(config, send, async (snapshot, tests) => {
    expect(snapshot[proposal.path]).toBe(
      runs === 0 ? script : script.replace(proposal.before, proposal.after),
    );
    expect(tests).toHaveLength(runs === 2 ? 2 : 1);
    expect(JSON.stringify(snapshot)).not.toContain("fixture-repo");

    return checks[runs++] ?? "inconclusive";
  });

  const signal = new AbortController().signal;

  return {
    run: (input = event) => agent.investigate(input, () => marked++, signal),
    read: () => agent.lookup(event, signal),
    writes,
    attempts,
    models: () => proposals,
  };
}

test("require a production event from the right issue, time and project before sharing source", async () => {
  for (const options of [
    { project: "222" },
    { env: "dev" },
    { date: "2024-01-02T12:00:00Z" },
    { response: 404 },
  ]) {
    const f = fixture(options);
    expect(await f.run()).toEqual({ state: "unconfirmed-event" });
    expect(f.models()).toBe(0);
    expect(f.writes).toEqual([]);
  }

  const regression = fixture({ tests: ["inconclusive"] });
  await regression.run({ ...event, kind: "regressed" });
  expect(regression.attempts[0]).toEndWith("/events/latest/");
});

test("stop on expired credentials, repository identity changes and unverified checkout bytes", async () => {
  for (const options of [{ response: 401 }, { denied: true }]) {
    const f = fixture(options);
    await expect(f.run()).rejects.toThrow(AccessDenied);
    expect(f.writes).toEqual([]);
  }

  for (const options of [{ differentRepo: true }, { mismatch: true }]) {
    const f = fixture(options);
    await expect(f.run()).rejects.toThrow();
    expect(f.models()).toBe(0);
    expect(f.writes).toEqual([]);
  }
});

test("require a reproduced error, passing fix and unchanged base, and constrain model edits", async () => {
  const cases: [Options, "not-reproduced" | "tests-failed" | "needs-review"][] = [
    [{ tests: ["passed"] }, "not-reproduced"],
    [{ tests: ["inconclusive"] }, "not-reproduced"],
    [{ tests: ["assertion-failed", "assertion-failed"] }, "tests-failed"],
    [{ tests: ["assertion-failed", "passed", "inconclusive"] }, "tests-failed"],
    [{ changedBase: true }, "needs-review"],
    [{ unsafe: true }, "needs-review"],
  ];

  for (const [options, state] of cases) {
    const f = fixture(options);
    expect(await f.run()).toEqual({ state });
    expect(f.writes).toEqual([]);
  }
});

test("verify one draft after a lost response and reconcile a later retry from a fresh worker", async () => {
  const url = "https://github.com/acme/web/pull/81";
  const f = fixture({ loseAck: true });
  expect(await f.run()).toEqual({ state: "verified", url });
  expect(await f.read()).toEqual({ state: "existing", url });
  expect(await f.run()).toEqual({ state: "existing", url });
  expect(f.models()).toBe(1);
  expect(f.writes).toEqual(["/git/trees", "/git/commits", "/git/refs", "/pulls"]);

  for (const options of [{ hidden: true }, { wrongSha: true }, { changedAfterWrite: true }]) {
    const uncertain = fixture(options);
    expect(await uncertain.run()).toEqual({ state: "unknown" });
    expect(uncertain.writes.filter((path) => path === "/pulls")).toHaveLength(1);
  }
});
