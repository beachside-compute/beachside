import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertChangelogBranch,
  buildInput,
  chooseChangelogPullRequest,
  EMPTY_LATEST,
  latestEntryDate,
  parseAddedChangesetLog,
  parseDecision,
  parseEntry,
  parseMergedPullRequests,
  publishChangelog,
  publishPlan,
  pullRequestText,
  replaceLatest,
  shouldDraft,
  sinceDate,
} from "../.github/changelog/draft.mjs";

const entry = `---
title: Run a command
date: 2026-01-09
description: You can run a command in a sandbox.
---

You can run a command in a sandbox. [#12](https://github.com/beachside-compute/beachside/pull/12)
`;

const decision = {
  userVisible: true,
  title: "Run a command",
  description: "You can run a command in a sandbox.",
  tweet: "You can run a command in a sandbox. https://beachside.run/changelog/#2026-01-09",
};

test("Friday 06:00 Chicago drafts, and the other scheduled hour does not", () => {
  expect(shouldDraft(new Date("2026-01-09T12:00:00Z"), "schedule")).toBe(true);
  expect(shouldDraft(new Date("2026-01-09T11:00:00Z"), "schedule")).toBe(false);
  expect(shouldDraft(new Date("2026-07-10T11:00:00Z"), "schedule")).toBe(true);
  expect(shouldDraft(new Date("2026-07-10T12:00:00Z"), "schedule")).toBe(false);
  expect(shouldDraft(new Date("2026-07-10T12:00:00Z"), "workflow_dispatch")).toBe(true);
});

test("the window starts the day after the newest entry, or one week back when there is none", () => {
  expect(latestEntryDate(["README.md", "9999-12-31.md", "2026-01-02.md", "2026-01-09.md"])).toBe(
    "2026-01-09",
  );
  expect(latestEntryDate(["9999-12-31.md"])).toBeNull();
  expect(sinceDate("2026-01-09", "2026-01-16")).toBe("2026-01-10");
  expect(sinceDate(null, "2026-01-16")).toBe("2026-01-09");
});

test("the README marker swap keeps the markers and rejects a missing pair", () => {
  const readme = `Intro\n\n<!-- changelog-latest -->\n${EMPTY_LATEST}\n<!-- /changelog-latest -->\n`;

  const next = replaceLatest(
    readme,
    "**Latest:** [Run a command](https://beachside.run/changelog/#2026-01-09)",
  );

  expect(next).toContain("[Run a command](https://beachside.run/changelog/#2026-01-09)");
  expect(next).toContain("<!-- changelog-latest -->");
  expect(next).toContain("<!-- /changelog-latest -->");
  expect(next).not.toContain(EMPTY_LATEST);
  expect(() => replaceLatest("# Beachside\n", EMPTY_LATEST)).toThrow("markers");
});

test("the repository README still has the markers", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");

  expect(readme).toContain("<!-- changelog-latest -->");
  expect(readme).toContain(EMPTY_LATEST);
  expect(readme).toContain("<!-- /changelog-latest -->");
});

test("entries must match the week and must not carry a token", () => {
  expect(parseEntry(entry, "2026-01-09").title).toBe("Run a command");
  expect(() => parseEntry(entry, "2026-01-16")).toThrow("2026-01-16");
  expect(() =>
    parseEntry(entry.replace("sandbox.", "sandbox. sk-abcdefghij"), "2026-01-09"),
  ).toThrow("token");
});

test("a quiet week is titled so it can be closed, and a long draft is flagged", () => {
  expect(pullRequestText({ userVisible: false }, "2026-01-09").title).toBe(
    "Nothing user-visible this week",
  );
  expect(pullRequestText({ userVisible: false }, "2026-01-09").body).toContain(
    "No changelog entry was added.",
  );

  const long = pullRequestText({ ...decision, tweet: "x".repeat(281) }, "2026-01-09");

  expect(long.body).toContain("Cut it to 280");
  expect(pullRequestText(decision, "2026-01-09").body).toContain("does not post it");
});

test("an open changelog pull request is reused, and other branches are ignored", () => {
  const chosen = chooseChangelogPullRequest([
    { number: 1, title: "docs", headRefName: "docs/readme", body: "", url: "" },
    { number: 2, title: "old", headRefName: "changelog/2026-01-02", body: "old", url: "" },
    { number: 3, title: "current", headRefName: "changelog/2026-01-09", body: "current", url: "" },
  ]);

  expect(chosen?.number).toBe(3);
  expect(chooseChangelogPullRequest([])).toBeNull();
  expect(() => assertChangelogBranch("main")).toThrow("Refusing");
});

test("a quiet week keeps an existing entry's title and otherwise says nothing shipped", () => {
  const existing = {
    number: 3,
    title: "Changelog 2026-01-09: Run a command",
    headRefName: "changelog/2026-01-09",
    body: "Draft tweet",
    url: "",
  };

  expect(publishPlan(null, { userVisible: false }, "2026-01-16", false)).toMatchObject({
    branch: "changelog/2026-01-16",
    mode: "empty",
    title: "Nothing user-visible this week",
  });
  expect(publishPlan(existing, { userVisible: false }, "2026-01-16", true)).toMatchObject({
    branch: "changelog/2026-01-09",
    mode: "note",
    title: existing.title,
  });
  expect(publishPlan(existing, { userVisible: false }, "2026-01-16", true).body).toContain(
    "Week of 2026-01-16: nothing user-visible.",
  );
  expect(publishPlan(existing, decision, "2026-01-16", true).mode).toBe("entry");
});

test("merged pull requests and added changesets become stable model input", () => {
  const merged = parseMergedPullRequests(
    [
      {
        number: 8,
        title: "Later",
        body: "b".repeat(12_050),
        mergedAt: "2026-01-12T00:00:00Z",
        url: "https://github.com/beachside-compute/beachside/pull/8",
        author: { login: "ada" },
      },
      {
        number: 4,
        title: "Earlier",
        body: "",
        mergedAt: "2026-01-03T00:00:00Z",
        url: "https://github.com/beachside-compute/beachside/pull/4",
        author: { login: "ada" },
      },
    ],
    "2026-01-10",
  );

  expect(merged.map((pull) => pull.number)).toEqual([8]);
  expect(merged[0].body.endsWith("[truncated]")).toBe(true);

  const added = parseAddedChangesetLog(
    [
      "abc1234\t2026-01-11T00:00:00Z",
      ".changeset/README.md",
      ".changeset/render.md",
      "",
      "def5678\t2026-01-12T00:00:00Z",
      ".changeset/cli.md",
    ].join("\n"),
  );

  expect(added.map((item) => item.path)).toEqual([".changeset/render.md", ".changeset/cli.md"]);

  const input = buildInput(
    "beachside-compute/beachside",
    "2026-01-16",
    null,
    [
      {
        number: 8,
        title: "Later",
        body: "Shipped.",
        mergedAt: "2026-01-12T00:00:00Z",
        url: "https://github.com/beachside-compute/beachside/pull/8",
        author: { login: "ada" },
      },
    ],
    "abc1234\t2026-01-11T00:00:00Z\n.changeset/render.md\n",
    () => "---\n'@beachside/render': patch\n---\n\nPublish the adapter.\n",
  );

  expect(input.sinceReason).toContain("looking back one week");
  expect(input.mergedPullRequests[0].author).toBe("ada");
  expect(input.changesets[0].body).toContain("Publish the adapter.");
  expect(parseDecision('{"userVisible": false}')).toEqual({ userVisible: false });
});

test("the prompt keeps the empty-week rule, the draft post, and the style placeholder", async () => {
  const prompt = await readFile(new URL("../.github/changelog/PROMPT.md", import.meta.url), "utf8");

  expect(prompt).toContain('{"userVisible": false}');
  expect(prompt).toContain("Do not push");
  expect(prompt).toContain("Do not post to X");
  expect(prompt).toContain("TODO");
  expect(prompt).toContain("Do not invent a sample");
  expect(prompt).toContain("competitor");
  expect(prompt).toContain("beachside-compute/beachside");
});

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });

  if (result.status !== 0) throw new Error(result.stderr || result.stdout);

  return result.stdout.trim();
}

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "changelog-draft-"));
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  const readme = `# Beachside\n\n<!-- changelog-latest -->\n${EMPTY_LATEST}\n<!-- /changelog-latest -->\n`;

  await mkdir(origin);
  git(origin, ["init", "--bare", "-b", "main"]);
  await mkdir(work, { recursive: true });
  git(work, ["init", "-b", "main"]);
  git(work, ["config", "user.email", "test@example.com"]);
  git(work, ["config", "user.name", "Test"]);
  await writeFile(join(work, "README.md"), readme);
  git(work, ["add", "README.md"]);
  git(work, ["commit", "-m", "init"]);
  git(work, ["remote", "add", "origin", origin]);
  git(work, ["push", "-u", "origin", "main"]);

  return { dir, origin, work };
}

test("publish pushes a changelog branch and does not move main", async () => {
  const fixture = await repo();
  const calls = [];

  try {
    const main = git(fixture.origin, ["rev-parse", "main"]);

    const plan = publishChangelog({
      root: fixture.work,
      weekOf: "2026-01-09",
      repository: "beachside-compute/beachside",
      decision,
      entryMarkdown: entry,
      openPullRequests: [],
      format: false,
      gh(args) {
        calls.push(args);
      },
    });

    expect(plan).toMatchObject({ branch: "changelog/2026-01-09", mode: "entry", number: null });
    expect(git(fixture.origin, ["rev-parse", "main"])).toBe(main);
    expect(
      git(fixture.origin, [
        "show",
        "changelog/2026-01-09:apps/docs/src/content/changelog/2026-01-09.md",
      ]),
    ).toContain("title: Run a command");
    expect(git(fixture.origin, ["show", "changelog/2026-01-09:README.md"])).toContain(
      "[Run a command](https://beachside.run/changelog/#2026-01-09)",
    );
    expect(calls[0]).toContain("create");
    expect(calls[0][calls[0].indexOf("--head") + 1]).toBe("changelog/2026-01-09");
    expect(calls[0][calls[0].indexOf("--base") + 1]).toBe("main");

    git(fixture.work, ["checkout", "main"]);
    calls.length = 0;

    const quiet = publishChangelog({
      root: fixture.work,
      weekOf: "2026-01-16",
      repository: "beachside-compute/beachside",
      decision: { userVisible: false },
      entryMarkdown: "",
      openPullRequests: [
        {
          number: 9,
          title: "Changelog 2026-01-09: Run a command",
          headRefName: "changelog/2026-01-09",
          body: "Draft tweet",
          url: "",
        },
      ],
      format: false,
      gh(args) {
        calls.push(args);
      },
    });

    expect(quiet.mode).toBe("note");
    expect(quiet.title).toBe("Changelog 2026-01-09: Run a command");
    expect(
      git(fixture.origin, ["ls-tree", "-r", "--name-only", "changelog/2026-01-09"]),
    ).not.toContain("2026-01-16.md");
    expect(calls[0][calls[0].indexOf("--title") + 1]).toBe(quiet.title);
    expect(calls[0]).toContain("edit");
    expect(git(fixture.origin, ["rev-parse", "main"])).toBe(main);

    git(fixture.work, ["checkout", "-B", "side", "main"]);

    const before = calls.length;

    expect(() =>
      publishChangelog({
        root: fixture.work,
        weekOf: "2026-01-16",
        repository: "beachside-compute/beachside",
        decision: { userVisible: false },
        entryMarkdown: "",
        openPullRequests: [],
        format: false,
        gh(args) {
          calls.push(args);
        },
      }),
    ).toThrow("Start on main");
    expect(calls).toHaveLength(before);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("a quiet week with no open pull request pushes an empty commit and no entry", async () => {
  const fixture = await repo();
  const calls = [];

  try {
    const plan = publishChangelog({
      root: fixture.work,
      weekOf: "2026-01-16",
      repository: "beachside-compute/beachside",
      decision: { userVisible: false },
      entryMarkdown: "",
      openPullRequests: [],
      format: false,
      gh(args) {
        calls.push(args);
      },
    });

    expect(plan.title).toBe("Nothing user-visible this week");
    expect(git(fixture.origin, ["log", "-1", "--format=%s", "changelog/2026-01-16"])).toBe(
      "Nothing user-visible this week",
    );
    expect(git(fixture.origin, ["diff", "main", "changelog/2026-01-16"])).toBe("");
    expect(calls[0][calls[0].indexOf("--title") + 1]).toBe("Nothing user-visible this week");
    expect(calls[0].join("\n")).not.toContain("refs/heads/main");
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});
