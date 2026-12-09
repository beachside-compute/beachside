import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addedVersions,
  assertChangelogBranch,
  buildInput,
  chooseChangelogPullRequest,
  collectReleaseInput,
  EMPTY_LATEST,
  latestEntryDate,
  parseDecision,
  parseEntry,
  publishChangelog,
  publishPlan,
  pullRequestText,
  replaceLatest,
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

test("an empty docs changelog looks back seven days, and the fixture is not an entry", () => {
  expect(latestEntryDate(["README.md", "9999-12-31.md", "2026-01-02.md", "2026-01-09.md"])).toBe(
    "2026-01-09",
  );
  expect(latestEntryDate(["9999-12-31.md"])).toBeNull();
  expect(sinceDate("2026-01-16")).toBe("2026-01-09");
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

const beforeNotes = `# beachside

## 0.1.0

### Patch Changes

- [#1](https://github.com/beachside-compute/beachside/pull/1) Thanks [@ada](https://github.com/ada)! - First.
`;

const afterNotes = `# beachside

## 0.2.0

### Patch Changes

- [#2](https://github.com/beachside-compute/beachside/pull/2) Thanks [@ada](https://github.com/ada)! - Write a whole file.
- Updated dependencies []:
  - @beachside/adapter@0.2.0

## 0.1.0

### Patch Changes

- [#1](https://github.com/beachside-compute/beachside/pull/1) Thanks [@ada](https://github.com/ada)! - First.
`;

test("only version sections that were not already released are kept", () => {
  const added = addedVersions(beforeNotes, afterNotes);

  expect(added.map((section) => section.version)).toEqual(["0.2.0"]);
  expect(added[0].text).toContain("Updated dependencies");
  expect(added[0].text).toContain("[#2](https://github.com/beachside-compute/beachside/pull/2)");
  expect(addedVersions(afterNotes, afterNotes)).toEqual([]);

  const input = buildInput("beachside-compute/beachside", "2026-01-16", {
    since: "2026-01-09",
    reason: "no docs changelog entry yet; package changelogs committed since 2026-01-09",
    files: [
      { path: "packages/sdk/CHANGELOG.md", before: beforeNotes, after: afterNotes },
      { path: "packages/cli/CHANGELOG.md", before: beforeNotes, after: beforeNotes },
    ],
  });

  expect(input.packages).toHaveLength(1);
  expect(input.packages[0].name).toBe("beachside");
  expect(input.packages[0].path).toBe("packages/sdk/CHANGELOG.md");
  expect(input.sinceReason).toContain("committed since 2026-01-09");
  expect(parseDecision('{"userVisible": false}')).toEqual({ userVisible: false });
});

test("the prompt keeps the release-note rules and the draft post", async () => {
  const prompt = await readFile(new URL("../.github/changelog/PROMPT.md", import.meta.url), "utf8");

  expect(prompt).toContain('{"userVisible": false}');
  expect(prompt).toContain("Do not push");
  expect(prompt).toContain("Do not post to X");
  expect(prompt).toContain("Updated dependencies");
  expect(prompt).toContain("recipe");
  expect(prompt).toContain("competitor");
  expect(prompt).toContain("beachside-compute/beachside");
});

function gitAt(cwd, date, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });

  if (result.status !== 0) throw new Error(result.stderr || result.stdout);

  return result.stdout.trim();
}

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

test("released notes come from package changelogs, not from older versions", async () => {
  const fixture = await repo();
  const notes = join(fixture.work, "packages/sdk/CHANGELOG.md");
  const entryPath = join(fixture.work, "apps/docs/src/content/changelog/2026-01-13.md");

  try {
    await mkdir(join(fixture.work, "packages/sdk"), { recursive: true });
    await writeFile(notes, beforeNotes);
    git(fixture.work, ["add", "packages/sdk/CHANGELOG.md"]);
    gitAt(fixture.work, "2026-01-01T00:00:00Z", ["commit", "-m", "0.1.0"]);

    expect(collectReleaseInput(fixture.work, "2026-01-16").packages).toEqual([]);

    await writeFile(notes, afterNotes);
    git(fixture.work, ["add", "packages/sdk/CHANGELOG.md"]);
    gitAt(fixture.work, "2026-01-12T00:00:00Z", ["commit", "-m", "0.2.0"]);

    const week = collectReleaseInput(fixture.work, "2026-01-16");

    expect(week.packages.map((item) => item.versions.map((section) => section.version))).toEqual([
      ["0.2.0"],
    ]);
    expect(week.sinceReason).toContain("committed since 2026-01-09");

    await mkdir(join(fixture.work, "apps/docs/src/content/changelog"), { recursive: true });
    await writeFile(
      entryPath,
      "---\ntitle: Earlier\ndate: 2026-01-13\ndescription: Earlier.\n---\n\nEarlier.\n",
    );
    git(fixture.work, ["add", "apps/docs/src/content/changelog/2026-01-13.md"]);
    gitAt(fixture.work, "2026-01-13T00:00:00Z", ["commit", "-m", "docs entry"]);

    const later = `${afterNotes.replace("## 0.2.0", "## 0.3.0\n\n### Patch Changes\n\n- [#3](https://github.com/beachside-compute/beachside/pull/3) Thanks [@ada](https://github.com/ada)! - Third.\n\n## 0.2.0")}`;

    await writeFile(notes, later);
    git(fixture.work, ["add", "packages/sdk/CHANGELOG.md"]);
    gitAt(fixture.work, "2026-01-14T00:00:00Z", ["commit", "-m", "0.3.0"]);

    const next = collectReleaseInput(fixture.work, "2026-01-16");

    expect(next.since).toBe("2026-01-13");
    expect(next.sinceReason).toContain("2026-01-13.md");
    expect(next.packages.map((item) => item.versions.map((section) => section.version))).toEqual([
      ["0.3.0"],
    ]);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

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
