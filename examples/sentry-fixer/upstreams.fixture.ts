import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { identity, type Incident } from "./delivery";
import { investigator, settings, type Transport } from "./investigate";
import type { TestResult } from "./isolate";
import type { Investigation } from "./queue";

export const event: Incident = {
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

export type Options = {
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
  filename?: string;
  content?: string;
  truncated?: boolean;
  noPull?: boolean;
  mismatch?: boolean;
  tests?: TestResult[];
};

export function fixture(options: Options = {}) {
  const writes: string[] = [];
  const attempts: string[] = [];
  const repo = { id: 314, full_name: "acme/web", default_branch: "main" };
  const refs = new Set<string>();
  const pulls = new Map<string, unknown>();
  let current = event;
  let runs = 0;
  let marked = 0;
  let reads = 0;
  let proposals = 0;

  const send: Transport = async (url, init) => {
    const auth = new Headers(init.headers).get("authorization");
    assert.equal(init.redirect, "error");

    if (url.host === "sentry.io") {
      assert.equal(auth, "Bearer fixture-read");
      assert.equal(url.searchParams.get("environment"), event.environment);
      assert.ok(url.pathname.includes(`/issues/${current.issue}/events/`));
      attempts.push(url.pathname);

      return Response.json(
        {
          groupID: current.issue,
          projectID: options.project ?? event.project,
          dateCreated: options.date ?? current.observed,
          tags: [{ key: "environment", value: options.env ?? "production" }],
          metadata: {
            type: "TypeError",
            filename: options.filename ?? proposal.path,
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
      assert.equal(auth, "Bearer fixture-model");
      assert.ok(!String(init.body).includes(secret));
      const prompt = JSON.parse(String(init.body)).messages[1].content;
      assert.deepEqual(JSON.parse(prompt).source, { [proposal.path]: script });
      assert.ok(!String(init.body).includes("fixture-repo"));
      const value = options.unsafe ? { ...proposal, path: ".github/workflows/ci.yml" } : proposal;

      return Response.json({
        choices: [
          {
            finish_reason: options.truncated ? "length" : "stop",
            message: { content: options.content ?? JSON.stringify(value) },
          },
        ],
      });
    }

    assert.equal(url.origin, "https://api.github.com");
    assert.equal(auth, "Bearer fixture-repo");
    assert.equal(url.pathname.startsWith("/repos/acme/web"), true);
    const path = url.pathname.slice("/repos/acme/web".length);

    if (options.denied) return new Response(null, { status: 403 });

    if (init.method === "POST") {
      assert.equal(marked, 1);
      writes.push(path);
      const body = JSON.parse(String(init.body));
      assert.ok(!String(init.body).includes(secret));

      if (path === "/git/trees") {
        assert.equal(body.base_tree, tree);
        assert.deepEqual(
          body.tree.map((file: { path: string }) => file.path),
          [proposal.path, `test/beachside-${identity(current).slice(0, 12)}.test.mjs`],
        );

        return Response.json({ sha: updated }, { status: 201 });
      }

      if (path === "/git/commits") {
        assert.deepEqual(body.parents, [base]);

        return Response.json(
          { sha: commit, tree: { sha: body.tree }, parents: [{ sha: base }] },
          { status: 201 },
        );
      }

      if (path === "/git/refs") {
        if (refs.has(body.ref)) return new Response(null, { status: 422 });
        refs.add(body.ref);

        return Response.json({ ref: body.ref, object: { sha: body.sha } }, { status: 201 });
      }

      if (path === "/pulls") {
        assert.equal(body.draft, true);
        assert.equal(body.base, "main");

        if (options.noPull) return new Response(null, { status: 503 });
        pulls.set(`acme:${body.head}`, {
          number: 81,
          body: body.body,
          state: "open",
          draft: true,
          user: { login: config.GITHUB_LOGIN },
          head: { ref: body.head, repo, sha: options.wrongSha ? base : commit },
          base: { ref: "main", repo, sha: options.changedAfterWrite ? updated : base },
        });

        if (options.loseAck) throw new Error("reply lost");

        return Response.json({ number: 81 }, { status: 201 });
      }
    }

    if (path === "") return Response.json(options.differentRepo ? { ...repo, id: 315 } : repo);

    if (path === "/pulls") {
      const head = url.searchParams.get("head");
      const matches = head ? [pulls.get(head)].filter(Boolean) : [...pulls.values()];

      return Response.json(options.hidden ? [] : matches);
    }

    if (path === "/git/ref/heads/main") {
      reads++;

      return Response.json({
        ref: "refs/heads/main",
        object: { sha: reads > 1 && options.changedBase ? commit : base },
      });
    }

    if (path.startsWith("/git/ref/heads/")) {
      const ref = "refs/" + path.slice("/git/ref/".length);

      return refs.has(ref)
        ? Response.json({ ref, object: { sha: commit } })
        : new Response(null, { status: 404 });
    }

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
    assert.equal(
      snapshot[proposal.path],
      runs === 0 ? script : script.replace(proposal.before, proposal.after),
    );
    assert.equal(tests.length, runs === 2 ? 2 : 1);
    assert.ok(!JSON.stringify(snapshot).includes("fixture-repo"));

    return checks[runs++] ?? "inconclusive";
  });

  const investigate: Investigation = (input, mark, signal) => {
    current = input;

    return agent.investigate(
      input,
      () => {
        mark();
        marked++;
      },
      signal,
    );
  };

  const signal = new AbortController().signal;

  return {
    investigate,
    lookup: agent.lookup,
    run: (input = event) => investigate(input, () => {}, signal),
    read: () => agent.lookup(current, signal),
    writes,
    attempts,
    models: () => proposals,
  };
}
