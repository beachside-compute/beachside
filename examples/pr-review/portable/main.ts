import { setTimeout as delay } from "node:timers/promises";
import { createCredentialBroker, githubActionsOidc } from "@beachside/credential-client";
import { SandboxCleanupError } from "beachside";
import { z } from "zod";
import { cleanup, connect, draft, type Broker } from "./sandbox";
import { reviewer, targetFor, UnknownPublication, type Target } from "./review";

const runtime = z.object({
  BEACHSIDE_BROKER_URL: z
    .url({ protocol: /^https$/ })
    .refine((value) => new URL(value).origin === value),
  BEACHSIDE_BROKER_AUDIENCE: z.string().min(1),
  FREESTYLE_API_KEY: z.string().trim().min(1),
  GITHUB_RUN_ID: z.string().regex(/^[1-9]\d*$/),
});

async function investigate(
  target: Target,
  broker: Broker,
  env: z.infer<typeof runtime>,
  signal: AbortSignal,
) {
  const start = Date.now();
  const client = await connect(env.FREESTYLE_API_KEY, signal);

  try {
    return await client.sandboxes.with(
      { labels: { "beachside.pr-review": env.GITHUB_RUN_ID } },
      async (box) => {
        console.log(JSON.stringify({ sandbox: box.id, head: target.head }));

        return draft(box, broker, target, signal);
      },
      { signal, cleanupTimeoutMs: 60_000 },
    );
  } finally {
    await cleanup(
      () => client.close(),
      "Could not close the sandbox client. Check the logged sandbox ID in Freestyle.",
    );
    console.log(JSON.stringify({ sandboxScopeSeconds: Math.ceil((Date.now() - start) / 1000) }));
  }
}

export async function run(
  target: Target,
  broker: Broker,
  url: string,
  signal: AbortSignal,
  produce: (signal: AbortSignal) => Promise<string>,
  transport: (url: URL, init: RequestInit) => Promise<Response> = fetch,
  pollMs = 20_000,
) {
  const publisher = await broker.issue(
    {
      integrations: [target.github],
      ttlSeconds: 1800,
      label: `pr-review #${target.number} ${target.head}`,
    },
    { signal },
  );

  try {
    if (publisher.kinds?.[target.github] !== "github") throw new Error("Invalid GitHub connection");

    const request = (path: string, init: RequestInit) =>
      transport(new URL(path, url), {
        ...init,
        redirect: "error",
        headers: {
          authorization: `Bearer ${publisher.token}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "user-agent": "beachside-pr-review",
        },
      });

    const superseded = new AbortController();
    const work = AbortSignal.any([signal, superseded.signal]);
    const review = reviewer(target, request, work);
    let stale = false;

    try {
      return await review.run(async () => {
        const done = new AbortController();

        async function watch() {
          const watching = AbortSignal.any([work, done.signal]);

          let failures = 0;

          while (!watching.aborted) {
            await delay(pollMs, undefined, { signal: watching });

            try {
              const current = await review.current(watching);
              failures = 0;

              if (!current && !watching.aborted) {
                stale = true;
                superseded.abort();
              }
            } catch (error) {
              if (watching.aborted) return;

              if (++failures >= 2) throw error;
            }
          }
        }

        const watcher = watch().catch(() => {
          if (!done.signal.aborted) superseded.abort();
        });

        try {
          const result = await produce(work);

          work.throwIfAborted();

          return result;
        } finally {
          done.abort();
          await watcher;
        }
      });
    } catch (error) {
      if (stale && !signal.aborted && !(error instanceof SandboxCleanupError))
        return { status: "superseded" };

      throw error;
    }
  } finally {
    await cleanup(
      () => broker.revoke(publisher.id, { signal: AbortSignal.timeout(10_000) }),
      "Publisher grant revocation failed. Check the broker before expiry.",
    );
  }
}

async function main() {
  const env = process.env;
  const file = env.GITHUB_EVENT_PATH;

  if (!file) throw new Error("Missing GitHub event");

  const target = targetFor(await Bun.file(file).text(), env);

  if (!target) return { status: "ineligible" };

  if (!env.FREESTYLE_API_KEY?.trim()) {
    console.error("FREESTYLE_API_KEY is missing from this Actions job.");
    throw new Error("Missing provider access");
  }

  const config = runtime.parse(env);

  const broker = createCredentialBroker({
    url: config.BEACHSIDE_BROKER_URL,
    auth: githubActionsOidc({
      audience: config.BEACHSIDE_BROKER_AUDIENCE,
      env: {
        ACTIONS_ID_TOKEN_REQUEST_URL: env.ACTIONS_ID_TOKEN_REQUEST_URL,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      },
    }),
  });

  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  try {
    return await run(
      target,
      broker,
      config.BEACHSIDE_BROKER_URL,
      AbortSignal.any([interrupt.signal, AbortSignal.timeout(26 * 60_000)]),
      (signal) => investigate(target, broker, config, signal),
    );
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main()));
  } catch (error) {
    console.error(
      error instanceof UnknownPublication
        ? "Review publication is unknown. Inspect the PR reviews before rerunning."
        : error instanceof SandboxCleanupError
          ? "Sandbox destruction was not confirmed. Check the logged sandbox ID in Freestyle before rerunning."
          : "Review failed. Check the workflow settings, broker access, sandbox cleanup and GitHub reviews.",
    );
    process.exitCode = 1;
  }
}
