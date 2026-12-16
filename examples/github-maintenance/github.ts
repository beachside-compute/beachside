import { createHash } from "node:crypto";
import { z } from "zod";

export const sha = z.string().regex(/^[0-9a-f]{40}$/);

export const repository = z
  .string()
  .regex(/^[\w-]+\/[\w.-]+$/)
  .refine((value) => !value.endsWith("/.") && !value.endsWith("/.."));

export const settings = z.object({
  GITHUB_REPOSITORY: repository,
  GITHUB_REPOSITORY_ID: z.string().regex(/^[1-9]\d*$/),
  GITHUB_SHA: sha,
  GITHUB_REF: z.string().min(1),
  GITHUB_TOKEN: z.string().min(1),
});

export type Settings = z.infer<typeof settings>;

export type Transport = (url: URL, init: RequestInit) => Promise<Response>;

export const ref = z.object({
  ref: z.string(),
  object: z.object({ type: z.literal("commit"), sha }),
});

export const owner = z.object({ login: z.string() });
export const repo = z.object({ id: z.int().positive(), full_name: repository });
export const branch = z.object({ ref: z.string(), sha, repo: repo.nullable() });

export class UnknownWrite extends Error {}

export class RequestFailure extends Error {
  constructor(
    readonly status: number,
    action: "read" | "write" = "read",
  ) {
    super(`GitHub ${action} failed (${status})`);
  }
}

export class GitHub {
  readonly name: string;
  readonly id: number;
  readonly base: string;
  readonly sha: string;
  readonly web: string;
  readonly api: string;

  private constructor(
    settings: Settings,
    base: string,
    private request: Transport,
  ) {
    this.name = settings.GITHUB_REPOSITORY;
    this.id = Number(settings.GITHUB_REPOSITORY_ID);
    this.base = base;
    this.sha = settings.GITHUB_SHA;
    this.web = `https://github.com/${this.name}`;
    this.api = `/repos/${this.name}`;
  }

  static async open(config: Settings, transport: Transport = fetch) {
    const request: Transport = (url, init) => {
      if (url.origin !== "https://api.github.com") throw new Error("Unexpected API origin");

      return transport(url, {
        ...init,
        redirect: init.redirect === "manual" ? "manual" : "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${config.GITHUB_TOKEN}`,
          "content-type": "application/json",
          "user-agent": "beachside-github-maintenance",
        },
      });
    };

    const metadata = await request(
      new URL(`https://api.github.com/repos/${config.GITHUB_REPOSITORY}`),
      {},
    );

    if (!metadata.ok) throw new RequestFailure(metadata.status);

    const data = repo
      .extend({ default_branch: z.string().regex(/^[\w.-]+(?:\/[\w.-]+)*$/) })
      .parse(await metadata.json());

    if (
      data.default_branch.split("/").some((part) => part.startsWith(".") || part.endsWith(".")) ||
      data.full_name !== config.GITHUB_REPOSITORY ||
      String(data.id) !== config.GITHUB_REPOSITORY_ID ||
      config.GITHUB_REF !== `refs/heads/${data.default_branch}`
    )
      throw new Error("Expected this repository's default branch");

    return new GitHub(config, data.default_branch, request);
  }

  get<T>(path: string, schema: z.ZodType<T>) {
    return this.read(path, schema, "error");
  }

  async reference<T>(path: string, schema: z.ZodType<T>) {
    try {
      return await this.read(path, schema, "manual");
    } catch (error) {
      if (
        error instanceof RequestFailure &&
        [301, 302, 303, 307, 308, 404, 410].includes(error.status)
      )
        return;
      throw error;
    }
  }

  private async read<T>(
    path: string,
    schema: z.ZodType<T>,
    redirect: "error" | "manual",
  ): Promise<T> {
    const response = await this.request(new URL(`https://api.github.com${this.api}${path}`), {
      redirect,
    });

    if (!response.ok) throw new RequestFailure(response.status);

    return schema.parse(await response.json());
  }

  async write<T>(
    path: string,
    body: Record<string, z.util.JSONType>,
    schema: z.ZodType<T>,
    method: "POST" | "PATCH" = "POST",
  ): Promise<T> {
    const response = await this.request(new URL(`https://api.github.com${this.api}${path}`), {
      method,
      body: JSON.stringify(body),
    }).catch(() => null);

    if (response && response.status >= 400 && response.status < 500 && response.status !== 408)
      throw new RequestFailure(response.status, "write");

    if (response?.status === (method === "POST" ? 201 : 200)) {
      const result = schema.safeParse(await response.json().catch(() => null));

      if (result.success) return result.data;
    }

    throw new UnknownWrite();
  }

  async current() {
    const head = await this.get(`/git/ref/heads/${this.base}`, ref);

    return head.ref === `refs/heads/${this.base}` && head.object.sha === this.sha;
  }

  async files() {
    const commit = await this.get(
      `/git/commits/${this.sha}`,
      z.object({ sha, tree: z.object({ sha }) }),
    );

    if (commit.sha !== this.sha) throw new Error("Unverified commit");

    const tree = await this.get(
      `/git/trees/${commit.tree.sha}?recursive=1`,
      z.object({
        sha,
        truncated: z.literal(false),
        tree: z.array(
          z.object({
            path: z.string(),
            type: z.string(),
            mode: z.string(),
            sha,
            size: z.int().nonnegative().optional(),
          }),
        ),
      }),
    );

    if (tree.sha !== commit.tree.sha) throw new Error("Unverified tree");

    return {
      base: tree.sha,
      files: tree.tree.filter(
        (file) =>
          file.type === "blob" &&
          file.mode === "100644" &&
          (file.size ?? Infinity) <= 32768 &&
          file.path.length <= 240 &&
          /^(?:src|test|tests|packages|apps)\/(?:[A-Za-z0-9_-][\w.-]*\/)*[A-Za-z0-9_-][\w.-]*\.(?:ts|js)$/.test(
            file.path,
          ) &&
          !/(?:^|\/)(?:dist|vendor|node_modules|generated|build)\/|(?:\.generated|\.d|\.min)\.[tj]s$/.test(
            file.path,
          ),
      ),
    };
  }

  async blob(id: string) {
    const blob = await this.get(
      `/git/blobs/${id}`,
      z.object({ sha, encoding: z.literal("base64"), content: z.string().max(50000) }),
    );

    const bytes = Buffer.from(blob.content, "base64");
    const digest = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

    if (blob.sha !== id || digest !== id || bytes.length > 32768)
      throw new Error("Unverified file");

    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch (error) {
      if (error instanceof TypeError) return;
      throw error;
    }
  }
}
