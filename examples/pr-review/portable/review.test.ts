import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCredentialBroker, githubActionsOidc } from "@beachside/credential-client";
import type { ExecOutput, SandboxHandle } from "beachside";
import { run } from "./main";
import { reviewer, targetFor, UnknownPublication } from "./review";
import { configure, draft } from "./sandbox";

const url = "https://broker.example.invalid";
const repo = { full_name: "acme/web", default_branch: "trunk" };
const head = "a".repeat(40);
const base = "b".repeat(40);
const newer = "c".repeat(40);

const env = {
  GITHUB_REPOSITORY: repo.full_name,
  GITHUB_EVENT_NAME: "pull_request_target",
  REVIEW_GITHUB: "github-42",
  REVIEW_OPENROUTER: "reviews-router",
  REVIEW_MODEL: "fixture/model",
  REVIEW_LOGIN: "review[bot]",
};

const pr = {
  number: 27,
  draft: false,
  state: "open",
  author_association: "MEMBER",
  head: { sha: head, ref: "topic", repo },
  base: { sha: base, ref: "trunk", repo },
};

function payload(action: string, pull = pr) {
  return JSON.stringify({ action, repository: repo, pull_request: pull });
}

const target = targetFor(payload("opened"), env)!;
const body = "The change handles an empty input.";

const output = JSON.stringify({
  body,
  comments: [{ path: "a.ts", line: 5, body: "Check the return value." }],
});

const path = "/api/v3/repos/acme/web/pulls/27";

const entry = {
  id: 751,
  user: { login: env.REVIEW_LOGIN },
  state: "COMMENTED",
  submitted_at: "2026-01-01T00:00:00Z",
  commit_id: head,
  body: `${body}\n\n<!-- beachside:pr-review:27:${head} -->`,
};

function github(options: { loseReply?: boolean; invisible?: boolean; wrongId?: boolean } = {}) {
  const reviews: (typeof entry)[] = [];
  const posts: string[] = [];
  let current = pr;

  async function request(route: string, init: RequestInit) {
    if (route === path) return Response.json(current);

    if (init.method === "POST") {
      expect(route).toBe(`${path}/reviews`);
      posts.push(String(init.body));

      if (!options.invisible) reviews.push(entry);

      if (options.loseReply) throw new Error("Lost the reply");

      return Response.json(options.wrongId ? { ...entry, id: 752 } : entry);
    }

    const page = Number(new URL(route, url).searchParams.get("page"));

    return Response.json(reviews.slice((page - 1) * 100, page * 100));
  }

  return {
    request,
    reviews,
    posts,
    push(sha: string) {
      current = { ...pr, head: { ...pr.head, sha } };
    },
  };
}

const signal = new AbortController().signal;

test("only same-repository, ready PRs by trusted authors against the default branch qualify", () => {
  for (const action of ["opened", "ready_for_review", "synchronize"])
    expect(targetFor(payload(action), env)).toEqual(target);

  for (const change of [
    { draft: true },
    { state: "closed" },
    { author_association: "CONTRIBUTOR" },
    { base: { ...pr.base, ref: "other" } },
    { head: { ...pr.head, repo: { ...repo, full_name: "fork/web" } } },
  ])
    expect(targetFor(payload("opened", { ...pr, ...change }), env)).toBeNull();

  expect(() =>
    targetFor(payload("opened", { ...pr, head: { ...pr.head, sha: "topic" } }), env),
  ).toThrow();
  expect(() => targetFor(payload("edited"), env)).toThrow();
  expect(() =>
    targetFor(payload("opened"), { ...env, GITHUB_EVENT_NAME: "pull_request" }),
  ).toThrow();
});

test("publish a single comment on the event SHA and verify it, even after losing the response", async () => {
  for (const loseReply of [false, true]) {
    const api = github({ loseReply });
    const review = reviewer(target, api.request, signal);

    expect(await review.run(async () => output)).toEqual({
      status: "verified",
      id: entry.id,
      sha: head,
      url: "https://github.com/acme/web/pull/27#pullrequestreview-751",
    });
    expect(JSON.parse(api.posts[0]!)).toEqual({
      commit_id: head,
      body: entry.body,
      event: "COMMENT",
      comments: [{ path: "a.ts", line: 5, body: "Check the return value.", side: "RIGHT" }],
    });
    expect(
      (
        await review.run(async () => {
          throw new Error("No second sandbox");
        })
      ).status,
    ).toBe("existing");
    expect(api.posts).toHaveLength(1);
  }
});

test("superseded heads and redelivered events cannot displace a verified final review", async () => {
  const api = github();
  const older = reviewer(target, api.request, signal);

  expect(
    (
      await older.run(async () => {
        api.push(newer);

        return output;
      })
    ).status,
  ).toBe("superseded");
  expect(api.posts).toHaveLength(0);

  const final = reviewer(
    { ...target, head: newer },
    async (route, init) => {
      const response = await api.request(route, init);

      if (init.method === "POST") {
        api.reviews[0] = { ...entry, commit_id: newer, body: entry.body.replace(head, newer) };
      }

      return response;
    },
    signal,
  );

  expect((await final.run(async () => output)).status).toBe("verified");
  expect((await older.run(async () => output)).status).toBe("superseded");
  expect((await final.run(async () => output)).status).toBe("existing");
  expect(api.posts).toHaveLength(1);
  expect(JSON.parse(api.posts[0]!).commit_id).toBe(newer);
});

test("accept only an attributed, submitted review on this head, including later pages and racing publications", async () => {
  const api = github();

  api.reviews.push(...Array.from({ length: 100 }, () => ({ ...entry, user: { login: "other" } })));
  api.reviews.push(
    { ...entry, state: "PENDING" },
    { ...entry, commit_id: newer },
    { ...entry, body: "Someone else's review" },
  );

  const review = reviewer(target, api.request, signal);

  expect(
    (
      await review.run(async () => {
        api.reviews.push(entry);

        return output;
      })
    ).status,
  ).toBe("existing");

  expect(api.posts).toHaveLength(0);
});

test("an empty or unsafe draft and an unverified POST never succeed", async () => {
  const api = github();
  const review = reviewer(target, api.request, signal);

  for (const result of [
    "",
    "done",
    JSON.stringify({ body, comments: [], event: "APPROVE" }),
    JSON.stringify({ body: `bsg_${"a".repeat(64)}`, comments: [] }),
    JSON.stringify({ body, comments: [{ path: "../a", line: 1, body }] }),
  ])
    await expect(review.run(async () => result)).rejects.toThrow();

  expect(api.posts).toHaveLength(0);

  for (const options of [
    { invisible: true },
    { invisible: true, loseReply: true },
    { wrongId: true },
  ]) {
    const uncertain = github(options);

    await expect(
      reviewer(target, uncertain.request, signal).run(async () => output),
    ).rejects.toThrow(UnknownPublication);
    expect(uncertain.posts).toHaveLength(1);
  }
});

function brokerFixture(revokeFails = false) {
  const events: string[] = [];
  const tokens: string[] = [];

  const broker = createCredentialBroker({
    url,
    auth: githubActionsOidc({
      audience: "fixture-audience",
      env: {
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid/token",
      },
      async fetch(request) {
        expect(new URL(request.url).searchParams.get("audience")).toBe("fixture-audience");

        return Response.json({ value: "fixture.jwt.signature" });
      },
    }),
    async fetch(request) {
      expect(request.headers.get("authorization")).toBe("Bearer fixture.jwt.signature");

      if (request.method === "DELETE") {
        events.push("revoke");

        if (revokeFails) throw new Error("private failure");

        return new Response(null, { status: 204 });
      }

      const { integrations } = await request.json();
      const id = integrations[0];
      const token = `bsg_${String(tokens.length + 1).repeat(64)}`;
      events.push(`grant ${id}`);
      tokens.push(token);

      expect(integrations).toHaveLength(1);

      return Response.json(
        {
          id: crypto.randomUUID(),
          token,
          integrations,
          expiresAt: "2030-01-01T00:00:00Z",
          kinds: { [id]: id === target.github ? "github" : "openrouter" },
        },
        { status: 201 },
      );
    },
  });

  return { broker, events, tokens };
}

function result(stdout: string): ExecOutput {
  return {
    exitCode: 0,
    stdout: new TextEncoder().encode(stdout),
    stderr: new Uint8Array(),
    truncated: false,
    stdoutText: () => stdout,
    stderrText: () => "",
    stdoutPreview: () => ({ text: stdout, shortened: false }),
    stderrPreview: () => ({ text: "", shortened: false }),
  };
}

test("a retry keeps the normal effort unless the workflow selected this attempt", () => {
  const event = payload("opened");
  expect(targetFor(event, { ...env, GITHUB_RUN_ATTEMPT: "2" })?.recoverOutputLimit).toBe(false);
  expect(targetFor(event, { ...env, REVIEW_OUTPUT_LIMIT_RETRY: "true" })?.recoverOutputLimit).toBe(
    false,
  );
});

test("only the pinned DeepSeek model gets a reasoning override in the guest configuration", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "portable-review-"));

  try {
    for (const [model, effort, recover] of [
      ["deepseek/deepseek-v4.1-flash-1017", "low", "false"],
      ["deepseek/deepseek-v4.1-flash-1017", "none", "true"],
      ["other/model", undefined, "true"],
    ] as const) {
      const child = Bun.spawnSync(["node", "-e", configure], {
        cwd,
        env: {
          PATH: process.env.PATH,
          REVIEW_MODEL: model,
          OPENROUTER_BASE_URL: url,
          REVIEW_OUTPUT_LIMIT_RETRY: recover,
        },
      });

      expect(child.exitCode).toBe(0);
      const config = JSON.parse(await readFile(join(cwd, ".pi/agent/models.json"), "utf8"));
      const [configured] = config.providers.review.models;
      expect(configured).toMatchObject({ id: model, maxTokens: 8_192 });
      expect(configured.samplingParams?.reasoning?.effort).toBe(effort);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("separate checkout, model and runner grants and revoke all three in order", async () => {
  const { broker, events, tokens } = brokerFixture();
  const api = github();

  const box: Pick<SandboxHandle, "exec"> = {
    async exec(input) {
      if (!("command" in input) || input.command.kind !== "argv") throw new Error("Expected argv");
      const args = input.command.argv;
      expect(input.env?.HOME).toBe("/home/ubuntu");

      expect(JSON.stringify(input)).not.toContain(tokens[0]!);

      if (input.env?.GH_ENTERPRISE_TOKEN) {
        expect(input.env).toMatchObject({
          HEAD_SHA: head,
          BASE_SHA: base,
          GH_ENTERPRISE_TOKEN: tokens[1],
        });
        events.push("checkout");

        return result(head);
      }

      if (input.env?.OPENROUTER_API_KEY) {
        expect(input.env.OPENROUTER_API_KEY).toBe(tokens[2]);
        expect(args).toContain("read,grep,find,ls");
        events.push("pi");

        return result(output);
      }

      if (input.env?.OPENROUTER_BASE_URL) {
        expect(input.env.OPENROUTER_BASE_URL).toBe(`${url}/gateway/reviews-router/v1`);
        expect(input.env.REVIEW_OUTPUT_LIMIT_RETRY).toBe("true");
      }

      return result("");
    },
  };

  const completed = await run(
    target,
    broker,
    url,
    signal,
    (signal) =>
      draft(
        box,
        broker,
        targetFor(payload("opened"), {
          ...env,
          GITHUB_RUN_ATTEMPT: "2",
          REVIEW_OUTPUT_LIMIT_RETRY: "true",
        })!,
        signal,
      ),
    async (endpoint, init) => {
      expect(endpoint.origin).toBe(url);
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${tokens[0]}`);

      if (init.method === "POST") events.push("publish");

      return api.request(endpoint.pathname + endpoint.search, init);
    },
  );

  expect(completed.status).toBe("verified");
  expect(events).toEqual([
    "grant github-42",
    "grant github-42",
    "checkout",
    "revoke",
    "grant reviews-router",
    "pi",
    "revoke",
    "publish",
    "revoke",
  ]);
});

test("cancellation before publication still revokes the runner's grant", async () => {
  const { broker, events } = brokerFixture();
  const api = github();
  const work = new AbortController();

  const pending = run(
    target,
    broker,
    url,
    work.signal,
    async () => {
      work.abort();

      return output;
    },
    (endpoint, init) => api.request(endpoint.pathname + endpoint.search, init),
  );

  await expect(pending).rejects.toThrow();
  expect(api.posts).toHaveLength(0);
  expect(events).toEqual(["grant github-42", "revoke"]);
});

test("a failed grant cleanup preserves a verified or uncertain POST, even at the deadline", async () => {
  for (const invisible of [false, true]) {
    const { broker, events } = brokerFixture(true);
    const api = github({ loseReply: true, invisible });
    const deadline = new AbortController();

    const result = run(
      target,
      broker,
      url,
      deadline.signal,
      async () => output,
      async (endpoint, init) => {
        init.signal?.throwIfAborted();

        if (init.method === "POST") {
          deadline.abort();
          expect(init.signal?.aborted).toBe(true);
        }

        return api.request(endpoint.pathname + endpoint.search, init);
      },
    );

    if (invisible) await expect(result).rejects.toThrow(UnknownPublication);
    else expect((await result).status).toBe("verified");
    expect(api.posts).toHaveLength(1);
    expect(events).toEqual(["grant github-42", "revoke"]);
  }
});

test("a failed checkout revocation preserves a primary error and stops before model access", async () => {
  for (const valid of [false, true]) {
    const { broker, events } = brokerFixture(true);

    const box: Pick<SandboxHandle, "exec"> = {
      async exec(input) {
        return result("command" in input && input.env?.GH_ENTERPRISE_TOKEN && valid ? head : "");
      },
    };

    await expect(draft(box, broker, target, signal)).rejects.toThrow(
      valid ? "Checkout grant is still unconfirmed" : "Checkout did not match",
    );
    expect(events).toEqual(["grant github-42", "revoke"]);
  }
});

test("a transient poll failure recovers and finishing work cancels an in-flight poll", async () => {
  const { broker } = brokerFixture();
  const api = github();
  const pending = Promise.withResolvers<void>();
  let checks = 0;
  let cancelled = false;

  const result = await run(
    target,
    broker,
    url,
    signal,
    async () => {
      await pending.promise;

      return output;
    },
    async (endpoint, init) => {
      if (endpoint.pathname === path) {
        checks++;

        if (checks === 2) return new Response(null, { status: 503 });

        if (checks === 3) {
          pending.resolve();

          return new Promise<Response>((_, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => {
                cancelled = true;
                reject(new Error("Stopped watching"));
              },
              { once: true },
            );
          });
        }
      }

      return api.request(endpoint.pathname + endpoint.search, init);
    },
    1,
  );

  expect(result.status).toBe("verified");
  expect(cancelled).toBe(true);
  expect(checks).toBe(4);
  expect(api.posts).toHaveLength(1);
});

test("a new head cancels work immediately, two consecutive poll failures stop it safely", async () => {
  for (const stale of [false, true]) {
    const { broker } = brokerFixture();
    const api = github();
    let checks = 0;

    const result = run(
      target,
      broker,
      url,
      signal,
      async (work) => {
        if (!work.aborted)
          await new Promise<void>((resolve) =>
            work.addEventListener("abort", () => resolve(), { once: true }),
          );

        return output;
      },
      async (endpoint, init) => {
        if (endpoint.pathname === path && ++checks > 1) {
          if (!stale) return new Response(null, { status: 502 });
          api.push(newer);
        }

        return api.request(endpoint.pathname + endpoint.search, init);
      },
      1,
    );

    if (stale) expect((await result).status).toBe("superseded");
    else await expect(result).rejects.toThrow();
    expect(checks).toBe(stale ? 2 : 3);
    expect(api.posts).toHaveLength(0);
  }
});
