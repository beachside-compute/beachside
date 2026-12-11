// A stand-in beachbar Worker for `beachside board` and `create --board` tests: it answers the
// token and status calls beachbar's client makes, logs each one, and can be told to fail.
export const boardToken = `bbr_${"x".repeat(43)}`;

export const tokenId = "tok_abcdefghijkl";

/** The admin key the fake Worker accepts for board management. */
export const adminKey = "admin-key-0123456789abcdef";

export const ownerToken = `bbr_${"o".repeat(43)}`;

export type BoardMode = {
  rateLimited?: boolean;
  garbled?: boolean;
  revokeGone?: boolean;
};

export type BoardCall = { method: string; path: string; body: unknown; auth: string | null };

type BoardErrorBody = { code: string; reason: string; message: string; next: string[] };

type Envelope = { ok: true; data: unknown } | { ok: false; error: BoardErrorBody };

function reply(envelope: Envelope, status = 200): Response {
  return Response.json(envelope, { status });
}

function failure(status: number, code: string, reason: string, message: string): Response {
  return reply({ ok: false, error: { code, reason, message, next: [] } }, status);
}

export async function startFakeBoard() {
  const calls: BoardCall[] = [];
  let mode: BoardMode = {};
  const boards = new Map<string, { id: string; name: string }>();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      // Self-hosted boards live at /v1/b/<id>, Beachside Cloud org boards at /v1/t/<tenant>/b/<id>.
      const match = /^\/v1\/(?:t\/[a-z0-9]+\/)?b\/(b_[a-z0-9]+)(\/.*)$/.exec(url.pathname);
      const path = match?.[2] ?? url.pathname;

      const text =
        request.method === "GET" || request.method === "DELETE" ? "" : await request.text();

      const body: unknown = text === "" ? null : JSON.parse(text);

      calls.push({
        method: request.method,
        path,
        body,
        auth: request.headers.get("authorization"),
      });

      // A self-hosted Worker's board management, with its admin key.
      const admin = /^\/v1\/boards(?:\/([a-z0-9-]+))?$/.exec(url.pathname);

      if (admin) {
        if (request.headers.get("authorization") !== `Bearer ${adminKey}`)
          return failure(401, "UNAUTHORIZED", "bad_admin_key", "That admin key is wrong.");

        if (request.method === "GET" && !admin[1])
          return reply({
            ok: true,
            data: [...boards.values()].map(({ id, name }) => ({
              id,
              name,
              createdAt: 1,
              archivedAt: null,
            })),
          });

        if (request.method === "POST" && !admin[1]) {
          // SAFETY: beachbar's admin client sends { name, owner }.
          const { name, owner } = body as { name: string; owner: string };
          const id = `b_${name.replaceAll("-", "")}`;

          boards.set(name, { id, name });

          return reply({
            ok: true,
            data: {
              id,
              name,
              createdAt: 1,
              archivedAt: null,
              owner: {
                id: "tok_ownerownerown",
                agent: owner,
                role: "owner",
                createdAt: 1,
                expiresAt: null,
                revokedAt: null,
                token: ownerToken,
              },
            },
          });
        }

        if (request.method === "DELETE" && admin[1]) {
          boards.delete(admin[1]);

          return reply({ ok: true, data: null });
        }
      }

      if (request.method === "POST" && path === "/tokens") {
        if (mode.rateLimited)
          return failure(429, "RATE_LIMITED", "rate_limited", "Too many writes.");

        // A Worker that crashed halfway: the token is in the answer, but not as JSON.
        if (mode.garbled) return new Response(`{"ok":true,"data":{"token":"${boardToken}"`);

        // SAFETY: beachbar's client sends this body for a mint.
        const { agent, role } = body as { agent: string; role: string };

        return reply({
          ok: true,
          data: {
            id: tokenId,
            agent,
            role,
            createdAt: 1,
            expiresAt: Date.UTC(2030, 0, 1),
            revokedAt: null,
            token: boardToken,
          },
        });
      }

      if (request.method === "DELETE" && path.startsWith("/tokens/")) {
        const id = path.slice("/tokens/".length);

        if (mode.revokeGone) return failure(404, "NOT_FOUND", "token_not_found", `No token ${id}.`);

        return reply({
          ok: true,
          data: { id, agent: "w", role: "worker", createdAt: 1, expiresAt: null, revokedAt: 2 },
        });
      }

      if (request.method === "GET" && path === "/tokens") return reply({ ok: true, data: [] });

      if (request.method === "GET" && path === "/agents") return reply({ ok: true, data: [] });

      // An agent token `bbr_agent_<name>` is that worker on the board; nothing else is.
      if (request.method === "GET" && path === "/status") {
        const agent = /^Bearer bbr_agent_([a-z0-9-]+)$/.exec(
          request.headers.get("authorization") ?? "",
        )?.[1];

        if (!agent)
          return failure(401, "UNAUTHORIZED", "bad_token", "That token is not valid here.");

        return reply({
          ok: true,
          data: {
            board: {
              id: match?.[1] ?? "b_unknown",
              name: "api-backend",
              archived: false,
              settings: {
                staleMinutes: 15,
                workerTasks: true,
                guard: { mode: "off", checks: ["secret"], threshold: 0.5, onError: "allow" },
              },
            },
            me: { name: agent, role: "worker", tokenExpiresAt: null, status: null },
            holding: [],
            assigned: [],
            pending: 0,
            openTasks: 0,
            cursor: 0,
          },
        });
      }

      return failure(404, "NOT_FOUND", "no_route", `No route ${request.method} ${path}.`);
    },
  });

  const origin = `http://127.0.0.1:${server.port}`;

  return {
    calls,
    url: (id: string) => `${origin}/v1/b/${id}`,
    /** Where Beachside Cloud serves an org board. */
    hostedUrl: (tenant: string, id: string) => `${origin}/v1/t/${tenant}/b/${id}`,
    set(next: BoardMode) {
      mode = next;
    },
    reset() {
      mode = {};
      calls.length = 0;
      boards.clear();
    },
    stop: () => server.stop(true),
  };
}
