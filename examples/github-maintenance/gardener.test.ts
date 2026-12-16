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
    pullStatus?: number;
    compareStatus?: number;
    extraFiles?: number;
    invalidEncoding?: boolean;
  } = {},
) {
  const bytes = Buffer.from(source);
  const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const invalid = Buffer.from([0xff]);
  const invalidId = createHash("sha1").update("blob 1\0").update(invalid).digest("hex");

  const paths = [
    path,
    ...Array.from(
      { length: options.extraFiles ?? 0 },
      (_, i) => `tests/z${String(i).padStart(2, "0")}.test.ts`,
    ),
  ];

  const inspected: string[] = [];
  const edits: string[] = [];
  const writes: string[] = [];
  let body = "";
  let content = "";
  let checks = 0;

  const transport: Transport = async (url, init) => {
    expect(url.origin).toBe("https://api.github.com");
    expect(url.pathname.startsWith("/repos/acme/web")).toBe(true);
    const key = url.pathname.slice("/repos/acme/web".length);
    const reference = key.startsWith("/pulls/") || key.startsWith("/compare/");
    expect(init.redirect).toBe(reference ? "manual" : "error");

    if (init.method === "POST") {
      writes.push(key);
      const payload: unknown = JSON.parse(String(init.body));

      if (key === "/git/trees") {
        const change = z
          .object({
            base_tree: z.literal(before),
            tree: z.array(z.object({ path: z.string(), content: z.string() })).min(1),
          })
          .parse(payload);

        edits.push(...change.tree.map((item) => item.path));
        expect(edits.every((candidate) => paths.includes(candidate))).toBe(true);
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
          ...paths.map((path) => ({
            sha: blob,
            path,
            size: bytes.length,
            mode: "100644",
            type: "blob",
          })),
          ...(options.invalidEncoding
            ? [{ sha: invalidId, path: "src/legacy.js", size: 1, mode: "100644", type: "blob" }]
            : []),
          ...[".github/test.ts", "dist/no.ts", "src/../test.ts", "src/node_modules/x.ts"].map(
            (path) => ({ path, mode: "100644", type: "blob", sha: base, size: 20 }),
          ),
          { sha: base, path: "src/link.ts", size: 7, type: "blob", mode: "120000" },
        ],
      });

    if (key === "/git/blobs/" + invalidId)
      return Response.json({
        sha: invalidId,
        encoding: "base64",
        content: invalid.toString("base64"),
      });

    if (key === "/git/blobs/" + blob)
      return Response.json({
        sha: blob,
        encoding: "base64",
        content: options.badTree ? "eA==" : bytes.toString("base64"),
      });

    if (key.startsWith("/pulls/")) {
      inspected.push(key);

      if (options.pullStatus) return new Response(null, { status: options.pullStatus });

      return Response.json({
        number: Number(key.split("/").at(-1)),
        base: parent,
        merged: true,
        merge_commit_sha: merged,
      });
    }

    if (key === `/compare/${merged}...${base}`) {
      if (options.compareStatus) return new Response(null, { status: options.compareStatus });

      return Response.json({ merge_base_commit: { sha: options.unmerged ? sha : merged } });
    }

    throw new Error("Unexpected request");
  };

  return {
    run: (config = env, day = 0) => garden(config, transport, day),
    writes,
    edits,
    inspected,
    body: () => body,
    content: () => content,
  };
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

test("only unambiguous top-level removals become candidates", async () => {
  for (const source of [
    imports + skipped,
    imports + kept + skipped.replace('"abc"', '"def"'),
    imports + kept + "// preserve this\n" + skipped,
    imports.replace("node:test", "./local") + kept + skipped,
    imports + kept + skipped.replace("test.skip", "test"),
    imports + kept + skipped.replace("old", "flaky case #27"),
    imports + kept + skipped + 'test.only("focus", () => {});\n',
    imports + kept + skipped + "const broken = ;",
    `const example = \x60\n${expired}\x60;\n`,
    `function keep() {\n  ${expired}  return true;\n}\n`,
    "// TODO: ask about #37\n",
  ]) {
    expect(await candidates(path, source, async () => true)).toEqual([]);
    const api = fixture(source);
    expect((await api.run()).status).toBe("quiet");
    expect(api.writes).toEqual([]);
  }

  expect(await candidates(path, expired, async () => false)).toEqual([]);
  const behind = fixture(expired + "export const x=1;", { unmerged: true });
  expect((await behind.run()).status).toBe("quiet");
});

test("reject a deletion that would join the surrounding statements", async () => {
  const source = imports + kept + "const n = 1\n" + skipped + "(function run(){})()\n";
  const edits = await candidates(path, source, async () => true);
  expect(edits).toHaveLength(1);
  expect(remove(source, edits)).toBeUndefined();
  const api = fixture(source);
  expect((await api.run()).status).toBe("quiet");
  expect(api.writes).toEqual([]);
});

test("link each removal to its evidence and preserve surrounding bytes and line endings", async () => {
  const suffix = "export const flag = true;\n";
  const text = (imports + kept + skipped + expired + suffix).replaceAll("\n", "\r\n");
  const edits = await candidates(path, text, async (number) => number === 37);
  expect(edits).toMatchObject([
    { line: 4, evidence: { retained: 3 } },
    { line: 5, evidence: { merged: 37 } },
  ]);
  expect(remove(text, edits)).toBe((imports + kept + suffix).replaceAll("\n", "\r\n"));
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

test("manual runs only act on the default branch and skip non-UTF-8 blobs", async () => {
  const api = fixture(input, { invalidEncoding: true });
  const manual = { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" };
  await expect(api.run({ ...manual, GITHUB_REF: "refs/heads/feature" })).rejects.toThrow(
    "default branch",
  );
  await expect(api.run({ ...env, GITHUB_EVENT_NAME: "push" })).rejects.toThrow();
  expect(api.writes).toEqual([]);
  expect((await api.run(manual)).status).toBe("verified");
  expect(api.edits).toEqual([path]);
  expect((await api.run()).status).toBe("existing");
});

test("skip missing merge evidence, but propagate access and service errors", async () => {
  for (const field of ["pullStatus", "compareStatus"] as const) {
    for (const status of [301, 404, 410]) {
      const api = fixture(input + expired, { [field]: status });
      expect((await api.run()).status).toBe("verified");
      expect(api.content()).toBe((input + expired).replace(skipped, ""));
      expect(api.inspected).toEqual(["/pulls/37"]);
    }

    for (const status of [403, 429, 503]) {
      const api = fixture(input, { [field]: status });
      await expect(api.run()).rejects.toThrow(`GitHub read failed (${status})`);
      expect(api.writes).toEqual([]);
    }
  }
});

test("advance the next day by 24 files and wrap at the end of the tree", async () => {
  const api = fixture(input, { extraFiles: 25 });
  expect((await api.run(env, 1)).status).toBe("verified");
  expect(api.edits).toEqual(["tests/z23.test.ts", "tests/z24.test.ts", path]);
});

test("stop at four distinct PR lookups, three edited files and five deletions", async () => {
  const notes = Array.from({ length: 6 }, (_, i) => expired.replace("#37", "#" + (i + 1))).join("");
  const lookups = fixture(notes);
  expect((await lookups.run()).status).toBe("verified");
  expect(lookups.inspected).toEqual(["/pulls/1", "/pulls/2", "/pulls/3", "/pulls/4"]);
  expect(lookups.content()).toBe(notes.split("\n").slice(4).join("\n"));
  const files = fixture(input, { extraFiles: 4 });
  expect((await files.run()).status).toBe("verified");
  expect(files.edits).toEqual([path, "tests/z00.test.ts", "tests/z01.test.ts"]);
  expect(files.body().match(/^- \[/gm)).toHaveLength(5);
  expect(files.inspected).toEqual(["/pulls/37"]);
});
