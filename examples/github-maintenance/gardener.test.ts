import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { z } from "zod";
import { garden } from "./gardener";
import { candidates, remove } from "./prune";
import type { Transport } from "./github";

const base = "a".repeat(40);
const sha = "b".repeat(40);
const before = "c".repeat(40);
const after = "d".repeat(40);
const merged = "e".repeat(40);

const env = {
  GITHUB_EVENT_NAME: "schedule",
  GITHUB_REPOSITORY: "acme/web",
  GITHUB_REPOSITORY_ID: "14",
  GITHUB_REF: "refs/heads/main",
  GITHUB_SHA: base,
  GITHUB_TOKEN: "fixture",
};

const imports = `import { test } from "node:test";
import assert from "node:assert/strict";
`;

const kept = 'test("prefix", () => assert.equal(prefix("abc"), "a"));\n';
const skipped = 'test.skip("old", () => assert.equal(prefix("abc"), "a"));\n';
const expired = "// TODO(drop-after-merge #37): remove the temporary warning\n";
const input = imports + kept + skipped + expired + "export const flag = true;\n";
const path = "tests/prefix.test.ts";
const repo = { id: 14, full_name: "acme/web" };
const branch = "beachside/code-gardener";
const parent = { repo, ref: "main", sha: base };

function fixture(
  source = input,
  options: {
    orphan?: boolean;
    lost?: boolean;
    moved?: boolean;
    wrongAuthor?: boolean;
    wrongSha?: boolean;
    footer?: boolean;
    altered?: boolean;
    unknown?: boolean;
    unmerged?: boolean;
    truncated?: boolean;
    badTree?: boolean;
  } = {},
) {
  const bytes = Buffer.from(source);
  const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const writes: string[] = [];
  let body = "";
  let content = "";
  let checks = 0;

  const transport: Transport = async (url, init) => {
    expect(url.origin).toBe("https://api.github.com");
    expect(init.redirect).toBe("error");
    expect(url.pathname.startsWith("/repos/acme/web")).toBe(true);
    const key = url.pathname.slice("/repos/acme/web".length);

    if (init.method === "POST") {
      writes.push(key);
      const payload: unknown = JSON.parse(String(init.body));

      if (key === "/git/trees") {
        const change = z
          .object({
            base_tree: z.literal(before),
            tree: z.tuple([z.object({ path: z.literal(path), content: z.string() })]),
          })
          .parse(payload);

        content = change.tree[0].content;

        return Response.json({ sha: after }, { status: 201 });
      }

      if (key === "/git/commits")
        return Response.json(
          { sha, tree: { sha: after }, parents: [{ sha: base }] },
          { status: 201 },
        );

      if (key === "/git/refs")
        return Response.json(
          { ref: "refs/heads/" + branch, object: { sha, type: "commit" } },
          { status: 201 },
        );

      if (key === "/pulls") {
        const draft = z
          .object({
            head: z.literal(branch),
            base: z.literal("main"),
            body: z.string(),
            draft: z.literal(true),
          })
          .parse(payload);

        if (!options.unknown) body = draft.body;

        if (options.lost || options.unknown) throw new Error("reply lost");

        return Response.json({ number: 7 }, { status: 201 });
      }
    }

    if (!key) return Response.json({ ...repo, default_branch: "main" });

    if (key === "/pulls") {
      expect(url.searchParams.get("head")).toBe("acme:" + branch);

      return Response.json(
        body
          ? [
              {
                number: 7,
                draft: true,
                user: { login: options.wrongAuthor ? "someone" : "github-actions[bot]" },
                state: "open",
                base: parent,
                head: { repo, ref: branch, sha: options.wrongSha ? base : sha },
                body: options.footer
                  ? body.replaceAll("\n", "\r\n") + "\r\n\r\n<!-- CI footer -->\r\nBuild status"
                  : options.altered
                    ? "Edited\n" + body
                    : body,
              },
            ]
          : [],
      );
    }

    if (key === "/git/ref/heads/main")
      return Response.json({
        ref: "refs/heads/main",
        object: { type: "commit", sha: options.moved && ++checks > 1 ? sha : base },
      });

    if (key === "/git/matching-refs/heads/" + branch)
      return Response.json(
        options.orphan ? [{ ref: "refs/heads/" + branch, object: { sha, type: "commit" } }] : [],
      );

    if (key === "/git/commits/" + base) return Response.json({ sha: base, tree: { sha: before } });

    if (key === "/git/trees/" + before)
      return Response.json({
        sha: before,
        truncated: options.truncated ?? false,
        tree: [
          { sha: blob, path, size: bytes.length, mode: "100644", type: "blob" },
          ...[".github/test.ts", "dist/no.ts", "src/../test.ts", "src/node_modules/x.ts"].map(
            (path) => ({ path, mode: "100644", type: "blob", sha: base, size: 20 }),
          ),
          { sha: base, path: "src/link.ts", size: 7, type: "blob", mode: "120000" },
        ],
      });

    if (key === "/git/blobs/" + blob)
      return Response.json({
        sha: blob,
        encoding: "base64",
        content: options.badTree ? "eA==" : bytes.toString("base64"),
      });

    if (key === "/pulls/37")
      return Response.json({ number: 37, base: parent, merged: true, merge_commit_sha: merged });

    if (key === `/compare/${merged}...${base}`)
      return Response.json({ merge_base_commit: { sha: options.unmerged ? sha : merged } });
    throw new Error("Unexpected request");
  };

  return { run: () => garden(env, transport, 0), writes, body: () => body, content: () => content };
}

test("the draft shows exactly which coverage remains and verifies the prior merge", async () => {
  const api = fixture(input, { lost: true });
  expect(await api.run()).toEqual({
    status: "verified",
    sha,
    url: "https://github.com/acme/web/pull/7",
  });
  expect(api.content()).toBe(imports + kept + "export const flag = true;\n");
  expect(api.body()).toContain("prefix.test.ts#L3");
  expect(api.body()).toContain("https://github.com/acme/web/pull/37");
  expect(api.body()).not.toContain("temporary warning");
  expect((await api.run()).status).toBe("existing");
  expect(api.writes).toEqual(["/git/trees", "/git/commits", "/git/refs", "/pulls"]);
});

test("an automation footer leaves the verified proposal and the next run's duplicate guard intact", async () => {
  const api = fixture(input, { footer: true });
  expect((await api.run()).status).toBe("verified");
  expect((await api.run()).status).toBe("existing");
  expect(api.writes.filter((path) => path === "/pulls")).toHaveLength(1);
});

test("an uncertain removal never creates a branch", async () => {
  for (const source of [
    imports + skipped,
    imports + kept + skipped.replace('"abc"', '"def"'),
    imports + kept + "// preserve this\n" + skipped,
    imports.replace("node:test", "./local") + kept + skipped,
    imports + kept + skipped.replace("test.skip", "test"),
    imports + kept + skipped.replace("old", "flaky case #27"),
    imports + kept + "const n = 1\n" + skipped + "(function run(){})()\n",
    imports + kept + skipped + 'test.only("focus", () => {});\n',
    imports + kept + skipped + "const broken = ;",
    `const example = \x60\n${expired}\x60;\n`,
    "// TODO: ask about #37\n",
  ]) {
    const api = fixture(source);
    expect((await api.run()).status).toBe("quiet");
    expect(api.writes).toEqual([]);
  }

  const behind = fixture(expired + "export const x=1;", { unmerged: true });
  expect((await behind.run()).status).toBe("quiet");
});

test("missing acknowledgement with no readback and orphaned branches stop without destructive recovery", async () => {
  const api = fixture(input, { unknown: true });
  await expect(api.run()).rejects.toThrow();
  expect(api.writes.filter((key) => key === "/pulls")).toHaveLength(1);

  for (const options of [{ wrongAuthor: true }, { wrongSha: true }, { altered: true }]) {
    const changed = fixture(input, options);
    await expect(changed.run()).rejects.toThrow();
    expect(changed.writes.filter((key) => key === "/pulls")).toHaveLength(1);
  }

  for (const options of [{ orphan: true }, { truncated: true }, { badTree: true }]) {
    const blocked = fixture(input, options);
    await expect(blocked.run()).rejects.toThrow();
    expect(blocked.writes).toEqual([]);
  }

  const moved = fixture(input, { moved: true });
  expect((await moved.run()).status).toBe("superseded");
  expect(moved.writes).toEqual([]);
});

test("preserve surrounding bytes and line endings", async () => {
  const text = (imports + kept + skipped).replaceAll("\n", "\r\n");
  expect(remove(text, await candidates(path, text, async () => false))).toBe(
    (imports + kept).replaceAll("\n", "\r\n"),
  );
});
