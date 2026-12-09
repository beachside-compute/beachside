/**
 * Weekly changelog draft: collect public pull requests and changesets, swap the README marker,
 * and open or update one `changelog/YYYY-MM-DD` pull request.
 *
 *   bun .github/changelog/draft.mjs dry-run
 *   bun .github/changelog/draft.mjs guard
 *   bun .github/changelog/draft.mjs collect --out changelog-input.json
 *   bun .github/changelog/draft.mjs publish --input changelog-input.json --decision decision.json --entry entry.md
 *
 * dry-run only reads this repository. publish pushes a changelog branch and opens or updates one
 * pull request. It refuses any other branch, including main.
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPOSITORY = "beachside-compute/beachside";

export const CHANGELOG_DIR = "apps/docs/src/content/changelog";

export const LATEST_START = "<!-- changelog-latest -->";

export const LATEST_END = "<!-- /changelog-latest -->";

export const EMPTY_LATEST = "**Latest:** [Changelog](https://beachside.run/changelog)";

/** Keeps the content loader from warning on an empty directory. Never a published entry. */
export const FIXTURE_ENTRY = "9999-12-31.md";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

const TOKEN = /\b(bsg_|github_pat_|gh[pousr]_|sk-)[A-Za-z0-9_-]{8,}/;

function isString(value) {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isPlain(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function isNumber(value) {
  return Object.prototype.toString.call(value) === "[object Number]" && Number.isSafeInteger(value);
}

export function assertIsoDate(value) {
  if (!isString(value) || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`Expected YYYY-MM-DD, got ${JSON.stringify(value)}.`);
  }

  const [year, month, day] = value.split("-").map((part) => Number(part));
  const utc = new Date(Date.UTC(year, month - 1, day));

  if (Number.isNaN(utc.getTime()) || utc.toISOString().slice(0, 10) !== value) {
    throw new Error(`Invalid date ${value}.`);
  }

  return value;
}

export function addDays(iso, days) {
  const value = assertIsoDate(iso);
  const [year, month, day] = value.split("-").map((part) => Number(part));
  const utc = new Date(Date.UTC(year, month - 1, day));

  utc.setUTCDate(utc.getUTCDate() + days);

  return utc.toISOString().slice(0, 10);
}

export function chicagoParts(date) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });

  const parts = { year: "", month: "", day: "", hour: "", weekday: "" };

  for (const part of formatter.formatToParts(date)) {
    if (part.type === "year") parts.year = part.value;
    else if (part.type === "month") parts.month = part.value;
    else if (part.type === "day") parts.day = part.value;
    else if (part.type === "hour") parts.hour = part.value;
    else if (part.type === "weekday") parts.weekday = part.value;
  }

  return parts;
}

export function chicagoDate(date) {
  const parts = chicagoParts(date);

  return assertIsoDate(`${parts.year}-${parts.month}-${parts.day}`);
}

/** Scheduled runs draft only at Friday 06:00 America/Chicago. A manual run always drafts. */
export function shouldDraft(date, eventName) {
  if (eventName === "workflow_dispatch") return true;

  const parts = chicagoParts(date);

  return parts.weekday === "Fri" && Number(parts.hour) === 6;
}

export function assertRepository(name) {
  if (name !== REPOSITORY) {
    throw new Error(`Changelog drafts run only for ${REPOSITORY}.`);
  }

  return name;
}

export function assertChangelogBranch(name) {
  if (!isString(name) || !/^changelog\/\d{4}-\d{2}-\d{2}$/.test(name)) {
    throw new Error(
      `Refusing to publish ${JSON.stringify(name)}. Changelog branches are changelog/YYYY-MM-DD.`,
    );
  }

  assertIsoDate(name.slice("changelog/".length));

  return name;
}

export function latestEntryDate(names) {
  let latest = null;

  for (const name of names) {
    if (name === FIXTURE_ENTRY) continue;

    const match = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(name);

    if (!match) continue;

    const date = assertIsoDate(match[1]);

    if (latest === null || date > latest) latest = date;
  }

  return latest;
}

/** The day after the newest entry, or one week before this run when the page is still empty. */
export function sinceDate(latest, weekOf) {
  const week = assertIsoDate(weekOf);

  if (latest === null) return addDays(week, -7);

  return addDays(assertIsoDate(latest), 1);
}

export function renderLatestLine(entry) {
  if (entry === null) return EMPTY_LATEST;

  const date = assertIsoDate(entry.date);
  const title = entry.title.trim();

  if (!title || title.includes("]") || title.includes("\n")) {
    throw new Error("Changelog title cannot be empty or contain a newline or ].");
  }

  return `**Latest:** [${title}](https://beachside.run/changelog/#${date})`;
}

export function replaceLatest(readme, line) {
  const start = readme.indexOf(LATEST_START);
  const end = readme.indexOf(LATEST_END);

  if (start < 0 || end < start) throw new Error("README is missing changelog-latest markers.");

  return `${readme.slice(0, start + LATEST_START.length)}\n${line}\n${readme.slice(end)}`;
}

function oneLine(text, key) {
  if (text.includes("\n")) throw new Error(`${key} must be one line.`);

  return text;
}

function requiredString(value, key) {
  if (!isPlain(value) || !isString(value[key])) throw new Error(`Expected ${key} to be a string.`);

  const text = value[key].trim();

  if (!text) throw new Error(`Expected ${key} to be non-empty.`);

  return text;
}

export function parseDecision(text) {
  let value;

  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Changelog decision is not JSON.");
  }

  if (!isPlain(value) || (value.userVisible !== true && value.userVisible !== false)) {
    throw new Error("Changelog decision userVisible must be true or false.");
  }

  if (value.userVisible === false) return { userVisible: false };

  return {
    userVisible: true,
    title: oneLine(requiredString(value, "title"), "title"),
    description: oneLine(requiredString(value, "description"), "description"),
    tweet: oneLine(requiredString(value, "tweet"), "tweet"),
  };
}

export function parseEntry(markdown, weekOf) {
  const date = assertIsoDate(weekOf);
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(markdown.replace(/\r\n/g, "\n"));

  if (!match) throw new Error("Changelog entry is missing frontmatter.");

  const fields = {};

  for (const line of match[1].split("\n")) {
    const trimmed = line.trim();

    if (!trimmed) continue;

    const split = trimmed.indexOf(":");

    if (split < 1) throw new Error(`Bad frontmatter line: ${trimmed}`);

    const key = trimmed.slice(0, split).trim();
    let raw = trimmed.slice(split + 1).trim();

    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      raw = raw.slice(1, -1);
    }

    fields[key] = raw;
  }

  if (fields.date !== date) {
    throw new Error(`Entry date ${fields.date ?? ""} must be ${date}, matching the filename.`);
  }

  const title = fields.title?.trim() ?? "";
  const description = fields.description?.trim() ?? "";
  const body = match[2].trim();

  if (!title) throw new Error("Entry is missing a title.");

  if (!description) throw new Error("Entry is missing a description.");

  if (!body) throw new Error("Entry body is empty.");

  if (TOKEN.test(markdown)) throw new Error("Entry contains a token-like string.");

  return { date, title, description, body };
}

export function pullRequestText(decision, weekOf) {
  const date = assertIsoDate(weekOf);

  if (!decision.userVisible) {
    return {
      title: "Nothing user-visible this week",
      body: [
        "Nothing user-visible this week.",
        "",
        "No changelog entry was added. Close this pull request.",
        "",
        `Week of ${date}.`,
      ].join("\n"),
    };
  }

  const over = decision.tweet.length > 280;
  let title = `Changelog ${date}: ${decision.title}`;

  if (title.length > 240) title = `Changelog ${date}`;

  return {
    title,
    body: [
      "Draft X post for the maintainer to edit and post. This workflow does not post it.",
      "",
      decision.tweet,
      "",
      `${decision.tweet.length} characters${over ? ". Cut it to 280 before posting" : ""}.`,
      "",
      `Week of ${date}.`,
    ].join("\n"),
  };
}

function noteBody(existingBody, weekOf) {
  const date = assertIsoDate(weekOf);
  const note = `Week of ${date}: nothing user-visible. No entry was added.`;

  if (existingBody.includes(note)) return existingBody.trim();

  return `${existingBody.trim()}\n\n${note}`.trim();
}

export function changelogPullRequests(pulls) {
  if (!Array.isArray(pulls)) throw new Error("Open pull request list was not an array.");

  const matches = [];

  for (const pull of pulls) {
    if (!isPlain(pull) || !isString(pull.headRefName) || !isNumber(pull.number)) continue;

    if (!/^changelog\/\d{4}-\d{2}-\d{2}$/.test(pull.headRefName)) continue;

    matches.push({
      number: pull.number,
      title: isString(pull.title) ? pull.title : "",
      headRefName: pull.headRefName,
      body: isString(pull.body) ? pull.body : "",
      url: isString(pull.url) ? pull.url : "",
    });
  }

  return matches;
}

/** The newest open changelog branch, so a second run updates that pull request. */
export function chooseChangelogPullRequest(pulls) {
  let chosen = null;

  for (const pull of changelogPullRequests(pulls)) {
    if (chosen === null || pull.headRefName > chosen.headRefName) chosen = pull;
  }

  return chosen;
}

/**
 * What to push. An open pull request is updated in place. A quiet week with no open pull request
 * gets an empty commit and a title that is easy to close. A quiet week on a pull request that
 * already has an entry keeps that title and records the quiet week in the body.
 */
export function publishPlan(existing, decision, weekOf, hasEntries) {
  const date = assertIsoDate(weekOf);
  const text = pullRequestText(decision, date);
  const branch = assertChangelogBranch(existing ? existing.headRefName : `changelog/${date}`);

  if (decision.userVisible) {
    return {
      branch,
      mode: "entry",
      title: text.title,
      body: text.body,
      number: existing?.number ?? null,
    };
  }

  if (!existing || !hasEntries) {
    return {
      branch,
      mode: "empty",
      title: text.title,
      body: text.body,
      number: existing?.number ?? null,
    };
  }

  return {
    branch,
    mode: "note",
    title: existing.title || text.title,
    body: noteBody(existing.body, date),
    number: existing.number,
  };
}

function clip(text, max) {
  if (text.length <= max) return text;

  return `${text.slice(0, max)}\n\n[truncated]`;
}

export function parseMergedPullRequests(payload, since) {
  const start = assertIsoDate(since);

  if (!Array.isArray(payload)) throw new Error("Pull request list was not an array.");

  const pulls = [];

  for (const item of payload) {
    if (!isPlain(item)) throw new Error("Pull request entry was not an object.");

    const mergedAt = requiredString(item, "mergedAt");

    if (mergedAt.slice(0, 10) < start) continue;

    const author = isPlain(item.author) && isString(item.author.login) ? item.author.login : "";
    const body = isString(item.body) ? item.body : "";

    pulls.push({
      number: isNumber(item.number) && item.number > 0 ? item.number : 0,
      title: isString(item.title) && item.title.trim() ? item.title.trim() : "(untitled)",
      url: isString(item.url) ? item.url : "",
      mergedAt,
      author,
      body: clip(body, 12_000),
    });
  }

  pulls.sort((left, right) => {
    if (left.mergedAt < right.mergedAt) return -1;

    if (left.mergedAt > right.mergedAt) return 1;

    return left.number - right.number;
  });

  return pulls;
}

export function parseAddedChangesetLog(log) {
  const added = [];
  let commit = null;
  let addedAt = null;

  for (const line of log.split("\n")) {
    if (!line.trim()) continue;

    const header = /^([0-9a-f]{7,40})\t(\S.*)$/.exec(line);

    if (header) {
      commit = header[1];
      addedAt = header[2].trim();
      continue;
    }

    if (!commit || !addedAt) continue;

    const path = line.trim();

    if (!/^\.changeset\/[A-Za-z0-9._-]+\.md$/.test(path) || path === ".changeset/README.md")
      continue;

    added.push({ commit, addedAt, path });
  }

  return added;
}

export function buildInput(repository, weekOf, latest, mergedPayload, changesetLog, readChangeset) {
  const week = assertIsoDate(weekOf);
  const since = sinceDate(latest, week);
  const added = parseAddedChangesetLog(changesetLog);
  const changesets = [];

  for (const item of added) {
    changesets.push({
      path: item.path,
      commit: item.commit,
      addedAt: item.addedAt,
      body: clip(readChangeset(item.commit, item.path), 12_000),
    });
  }

  return {
    repository: assertRepository(repository),
    weekOf: week,
    since,
    sinceReason:
      latest === null
        ? "no changelog entry yet; looking back one week"
        : `day after changelog entry ${latest}`,
    mergedPullRequests: parseMergedPullRequests(mergedPayload, since),
    changesets,
    truncated: Array.isArray(mergedPayload) && mergedPayload.length >= 200,
  };
}

function runGit(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });

  if (result.error || result.status !== 0) {
    const detail = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim();

    throw new Error(`git ${args.join(" ")} failed.${detail ? ` ${detail}` : ""}`);
  }

  return result.stdout.trim();
}

function gitOk(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8" }).status === 0;
}

function runGh(args) {
  const result = spawnSync("gh", args, { encoding: "utf8" });

  if (result.error || result.status !== 0) {
    throw new Error(`gh ${args[0] ?? ""} ${args[1] ?? ""} failed.\n${result.stderr ?? ""}`);
  }

  return result.stdout.trim();
}

function commit(root, message, allowEmpty) {
  const args = [
    "-c",
    "user.name=github-actions[bot]",
    "-c",
    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
    "commit",
    "-m",
    message,
  ];

  if (allowEmpty) args.push("--allow-empty");

  runGit(root, args);
}

function entryNames(root) {
  const dir = join(root, CHANGELOG_DIR);

  if (!existsSync(dir)) return [];

  return readdirSync(dir);
}

function normalizeMarkdown(markdown) {
  return `${markdown.replace(/\r\n/g, "\n").trimEnd()}\n`;
}

function formatEntry(root, relative, enabled) {
  if (!enabled) return;

  const result = spawnSync("bunx", ["oxfmt", relative], { cwd: root, encoding: "utf8" });

  if (result.status !== 0) {
    throw new Error(`oxfmt ${relative} failed.\n${result.stderr ?? ""}`);
  }
}

/**
 * Commit the entry on a changelog branch and open or update its pull request.
 * `format: false` skips oxfmt, for tests. The default formats the new entry.
 */
export function publishChangelog(options) {
  const root = options.root;
  const weekOf = assertIsoDate(options.weekOf);
  const repository = assertRepository(options.repository);
  const decision = options.decision;
  const gh = options.gh ?? runGh;
  const head = runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]);

  if (head !== "main") throw new Error(`Refusing to publish from ${head}. Start on main.`);

  const open = chooseChangelogPullRequest(options.openPullRequests);
  const branch = assertChangelogBranch(open ? open.headRefName : `changelog/${weekOf}`);
  const fetched = gitOk(root, ["fetch", "origin", `${branch}:refs/remotes/origin/${branch}`]);

  if (fetched) runGit(root, ["checkout", "--detach", `origin/${branch}`]);
  else if (open) throw new Error(`Could not fetch ${branch} for pull request #${open.number}.`);
  else runGit(root, ["checkout", "-b", branch]);

  const hasEntries = latestEntryDate(entryNames(root)) !== null;
  const plan = publishPlan(open, decision, weekOf, hasEntries);

  if (plan.branch !== branch)
    throw new Error(`Refusing to switch from ${branch} to ${plan.branch}.`);

  if (decision.userVisible) {
    if (!isString(options.entryMarkdown) || !options.entryMarkdown.trim()) {
      throw new Error("A user-visible week is missing its changelog entry.");
    }

    const normalized = normalizeMarkdown(options.entryMarkdown);
    const parsed = parseEntry(normalized, weekOf);

    if (parsed.title !== decision.title) {
      throw new Error("Entry title does not match the decision title.");
    }

    renderLatestLine({ date: parsed.date, title: parsed.title });

    const relative = `${CHANGELOG_DIR}/${weekOf}.md`;
    const absolute = join(root, relative);

    mkdirSync(join(root, CHANGELOG_DIR), { recursive: true });
    writeFileSync(absolute, normalized);
    formatEntry(root, relative, options.format !== false);
    parseEntry(readFileSync(absolute, "utf8"), weekOf);

    const saved = [];

    for (const name of entryNames(root)) {
      if (name === FIXTURE_ENTRY) continue;

      const match = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(name);

      if (!match) continue;

      const date = match[1];
      const parsed = parseEntry(readFileSync(join(root, CHANGELOG_DIR, name), "utf8"), date);

      saved.push({ date: parsed.date, title: parsed.title });
    }

    saved.sort((left, right) => (left.date < right.date ? 1 : left.date > right.date ? -1 : 0));

    const readmePath = join(root, "README.md");

    writeFileSync(
      readmePath,
      replaceLatest(readFileSync(readmePath, "utf8"), renderLatestLine(saved[0] ?? null)),
    );
    runGit(root, ["add", "--", relative, "README.md"]);

    if (!gitOk(root, ["diff", "--cached", "--quiet"])) {
      commit(root, `Changelog ${weekOf}: ${decision.title}`);
    }
  } else if (!open) {
    commit(root, "Nothing user-visible this week", true);
  }

  if (runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]) === "main") {
    throw new Error("Refusing to push main.");
  }

  runGit(root, ["push", "origin", `HEAD:refs/heads/${branch}`]);

  const args =
    plan.number === null
      ? [
          "pr",
          "create",
          "--repo",
          repository,
          "--base",
          "main",
          "--head",
          branch,
          "--title",
          plan.title,
          "--body",
          plan.body,
        ]
      : [
          "pr",
          "edit",
          String(plan.number),
          "--repo",
          repository,
          "--title",
          plan.title,
          "--body",
          plan.body,
        ];

  gh(args);

  return plan;
}

function option(name) {
  const index = process.argv.indexOf(name);

  if (index < 0) return undefined;

  const value = process.argv[index + 1];

  if (!isString(value) || value.startsWith("--")) throw new Error(`Missing value for ${name}.`);

  return value;
}

function repository() {
  return assertRepository(process.env.GITHUB_REPOSITORY ?? REPOSITORY);
}

function ghJson(args) {
  return JSON.parse(runGh(args));
}

function readChangeset(root, commit, path) {
  if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new Error(`Bad changeset commit ${commit}.`);

  return runGit(root, ["show", `${commit}:${path}`]);
}

function loadInput(root, weekOf) {
  const names = entryNames(root);
  const latest = latestEntryDate(names);
  const since = sinceDate(latest, weekOf);

  const merged = ghJson([
    "pr",
    "list",
    "--repo",
    REPOSITORY,
    "--state",
    "merged",
    "--limit",
    "200",
    "--json",
    "number,title,body,mergedAt,url,author",
    "--search",
    `merged:>=${since}`,
  ]);

  const log = runGit(root, [
    "log",
    `--since=${since}T00:00:00Z`,
    "--diff-filter=A",
    "--pretty=format:%H%x09%cI",
    "--name-only",
    "--",
    ".changeset",
  ]);

  return buildInput(REPOSITORY, weekOf, latest, merged, log, (commit, path) =>
    readChangeset(root, commit, path),
  );
}

function loadOpen() {
  return ghJson([
    "pr",
    "list",
    "--repo",
    REPOSITORY,
    "--state",
    "open",
    "--limit",
    "50",
    "--json",
    "number,title,headRefName,body,url",
  ]);
}

function summarize(input, open) {
  const lines = [
    `Repository: ${input.repository}`,
    `Week of ${input.weekOf}. Since ${input.since} (${input.sinceReason}).`,
    `${input.mergedPullRequests.length} merged pull requests, ${input.changesets.length} changesets.`,
  ];

  const chosen = chooseChangelogPullRequest(open);

  lines.push(
    chosen
      ? `Open changelog pull request #${chosen.number} on ${chosen.headRefName}. A run would update it.`
      : `No open changelog pull request. A run would open changelog/${input.weekOf}.`,
  );

  const shown = input.mergedPullRequests.slice(0, 8);

  for (const pull of shown) lines.push(`  #${pull.number} ${pull.title}`);

  if (input.mergedPullRequests.length > shown.length) {
    lines.push(`  … ${input.mergedPullRequests.length - shown.length} more`);
  }

  return lines.join("\n");
}

function guard() {
  const nowArg = option("--now");
  const now = nowArg ? new Date(nowArg) : new Date();

  if (Number.isNaN(now.getTime())) throw new Error(`Invalid --now ${nowArg ?? ""}.`);

  const eventName = option("--event") ?? process.env.GITHUB_EVENT_NAME ?? "";
  const run = shouldDraft(now, eventName);
  const output = process.env.GITHUB_OUTPUT;

  if (output) appendFileSync(output, `run=${run ? "true" : "false"}\n`);

  console.log(
    run
      ? `Drafting the week of ${chicagoDate(now)}.`
      : "Skipping. It is not Friday 06:00 in America/Chicago.",
  );
}

function collect(dryRun) {
  const weekOf = option("--week") ?? chicagoDate(new Date());
  const input = loadInput(ROOT, weekOf);
  const open = loadOpen();

  console.error(summarize(input, open));

  if (dryRun) {
    console.log(JSON.stringify(input, null, 2));

    return;
  }

  const out = option("--out");

  if (!out) throw new Error("collect requires --out.");

  writeFileSync(out, `${JSON.stringify(input, null, 2)}\n`);
}

function publish() {
  const inputPath = option("--input");
  const decisionPath = option("--decision");
  const entryPath = option("--entry");

  if (!inputPath || !decisionPath) throw new Error("publish requires --input and --decision.");

  const input = JSON.parse(readFileSync(inputPath, "utf8"));
  const decision = parseDecision(readFileSync(decisionPath, "utf8"));

  const entryMarkdown =
    decision.userVisible && entryPath && existsSync(entryPath)
      ? readFileSync(entryPath, "utf8")
      : "";

  publishChangelog({
    root: ROOT,
    weekOf: input.weekOf,
    repository: repository(),
    decision,
    entryMarkdown,
    openPullRequests: loadOpen(),
  });
}

async function main() {
  const command = process.argv[2];

  if (command === "guard") {
    guard();

    return;
  }

  if (command === "dry-run") {
    repository();
    collect(true);

    return;
  }

  if (command === "collect") {
    repository();
    collect(false);

    return;
  }

  if (command === "publish") {
    publish();

    return;
  }

  throw new Error("Usage: draft.mjs guard|collect|dry-run|publish");
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Changelog draft failed.");
    process.exitCode = 1;
  }
}
