import { hostname } from "node:os";
import { DEFAULT_CLOUD_URL } from "beachside/reporting";
import { z } from "zod";
import manifest from "../package.json" with { type: "json" };
import { CliError, usage } from "./output";
import type { Session } from "./session";

export { DEFAULT_CLOUD_URL };

export const userAgent = `beachside-cli/${manifest.version} (${process.platform} ${process.arch}; ${hostname()})`;

/** The cloud address: BEACHSIDE_CLOUD_URL for local development and staging, else the default. */
export function cloudUrl(env: Session["ctx"]["env"]): string {
  return cloudOrigin(env.BEACHSIDE_CLOUD_URL || DEFAULT_CLOUD_URL, "BEACHSIDE_CLOUD_URL");
}

export function cloudOrigin(value: string, where: string): string {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw usage(`${where} is not a URL: ${value}`);
  }

  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

  if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw usage(`${where} must use https (http is allowed only for localhost): ${value}`);

  return url.origin;
}

/** A call to the cloud. The token goes only to the address that issued it. */
export async function callCloud(
  session: Session,
  origin: string,
  path: string,
  init: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Ignore `session.ctx.signal` so post-interrupt cleanup can finish within a bounded timeout. */
    detached?: boolean;
  } = {},
): Promise<Response> {
  const headers = {
    "user-agent": userAgent,
    accept: "application/json",
    ...(init.token && { authorization: `Bearer ${init.token}` }),
    ...(init.body !== undefined && { "content-type": "application/json" }),
    ...init.headers,
  };

  const signals: AbortSignal[] = init.detached ? [] : [session.ctx.signal];

  if (init.signal) signals.push(init.signal);

  if (init.timeoutMs) signals.push(AbortSignal.timeout(init.timeoutMs));

  try {
    return await fetch(new URL(path, origin), {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: signals.length ? AbortSignal.any(signals) : undefined,
      redirect: "error",
    });
  } catch (cause) {
    if (!init.detached && session.ctx.signal.aborted)
      throw new CliError("INTERRUPTED", "Interrupted");

    throw new CliError(
      "UNAVAILABLE",
      `Cannot reach Beachside Cloud at ${origin}: ${cause instanceof Error ? cause.message : String(cause)}`,
      "check the network and try again",
    );
  }
}

/** Only for reads or a known rejection. A lost mutation acknowledgement stays unknown. */
export function transientCloudError(status: number) {
  if (status !== 429 && status !== 408 && status < 500) return;

  return new CliError(
    status === 429 ? "RATE_LIMIT" : "UNAVAILABLE",
    status === 429 ? "Cloud rate limited the request" : `Cloud is unavailable (HTTP ${status})`,
    "wait and try again",
    undefined,
    "rejected",
    undefined,
    true,
  );
}

/** The response body checked against `schema`; a body that is not JSON fails the check. */
export async function parseBody<T>(response: Response, schema: z.ZodType<T>) {
  return schema.safeParse(await response.json().catch(() => undefined));
}
