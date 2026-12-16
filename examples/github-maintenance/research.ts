import { z } from "zod";
import type { GitHub } from "./github";
import { ReadFailure } from "./github";

export const ticket = z.object({
  repository_url: z.string(),
  number: z.int().positive(),
  state: z.enum(["open", "closed"]),
  title: z.string(),
  body: z.string().nullable(),
  pull_request: z.object({ merged_at: z.string().nullish() }).optional(),
});

type Ticket = z.infer<typeof ticket>;

const stop = new Set(
  (
    "with from after before when then using used this that which where will should would could have " +
    "what does into than while only also here more there foo bar the for and not bug cli src tests test apps " +
    "packages repro steps actual expected behavior result issue error fails failed failure return returns status please http https github"
  ).split(" "),
);

function terms(text: string) {
  const split = text.replace(/([a-z])([A-Z])/g, "$1 $2");
  const words = (text + " " + split).toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? [];

  return new Set(words.filter((word) => word.length <= 48 && !stop.has(word)));
}

function overlap(keys: string[], text: string) {
  const words = terms(text);

  return keys.filter((key) => words.has(key)).length;
}

function references(source: string, number: number) {
  const refs = new Set<number>();

  for (const match of source.matchAll(/(?:^|[\s(])#([1-9]\d{0,8})\b/g)) {
    const id = Number(match[1]);

    if (id !== number) refs.add(id);

    if (refs.size === 5) break;
  }

  return refs;
}

async function related(
  github: GitHub,
  number: number,
  keys: string[],
  source: string,
  hits: Hit[],
) {
  const recent = await github.get(
    "/issues?state=all&sort=updated&direction=desc&per_page=100",
    z.array(ticket),
  );

  const refs = references(source, number);

  for (const id of refs) {
    if (recent.some((item) => item.number === id)) continue;

    const other = await github
      .get(`/issues/${id}`, ticket.extend({ number: z.literal(id) }))
      .catch((err) => {
        if (err instanceof ReadFailure && err.status === 404) return;
        throw err;
      });

    if (other) recent.push(other);
  }

  const matches = recent
    .flatMap((item) => {
      if (item.repository_url !== `https://api.github.com${github.api}`)
        throw new Error("Unexpected repository");

      if (item.number === number) return [];
      const direct = refs.has(item.number);
      const score = overlap(keys, item.title);

      if (!direct && score < 2) return [];
      const kind = item.pull_request ? "PR" : "Issue";
      const url = `${github.web}/${item.pull_request ? "pull" : "issues"}/${item.number}`;
      const reason = direct ? "referenced in the report" : `${score} matching title terms`;
      const state = item.pull_request?.merged_at ? "merged" : item.state;

      return [
        {
          number: item.number,
          score: direct ? 100 : score,
          kind,
          line: `- [${kind} ${item.number}](${url}) (${state}) — ${reason}.`,
        },
      ];
    })
    .sort((a, b) => b.score - a.score);

  const shortlist = ["Issue", "PR"].flatMap((type) =>
    matches.filter((m) => m.kind === type).slice(0, 3),
  );

  const lines: string[] = [];

  for (const item of shortlist) {
    if (item.kind !== "PR" || !hits.length) {
      lines.push(item.line);
      continue;
    }

    const changes = await github.get(
      `/pulls/${item.number}/files?per_page=100`,
      z.array(z.object({ filename: z.string(), previous_filename: z.string().optional() })),
    );

    const touched = hits.find((hit) =>
      changes.some(
        (change) => change.filename === hit.path || change.previous_filename === hit.path,
      ),
    );

    lines.push(touched ? `${item.line} Its diff touches \`${touched.path}\`.` : item.line);
  }

  return lines;
}

type Hit = { path: string; line: number; score: number; exact: boolean; test: boolean };

async function code(github: GitHub, keys: string[], source: string) {
  const { files } = await github.files();

  const candidates = files
    .map((file) => {
      const exact = source.includes(file.path);

      return { file, exact, score: exact ? 100 : overlap(keys, file.path) };
    })
    .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path, "en"))
    .slice(0, 20);

  const hits: Hit[] = [];

  for (const { file, score, exact } of candidates) {
    const lines = (await github.blob(file.sha)).split("\n");
    let best = 0;
    let line = 1;

    for (const [i, text] of lines.entries()) {
      const weight = overlap(keys, text);

      if (weight <= best) continue;
      best = weight;
      line = i + 1;
    }

    if (!exact && (best === 0 || score + best < 2)) continue;
    hits.push({
      path: file.path,
      score: score + best,
      line,
      exact,
      test: /\.(test|spec)\.[jt]s$|(?:^|\/)tests?\//.test(file.path),
    });
  }

  hits.sort((a, b) => b.score - a.score);

  return {
    count: candidates.length,
    hits: [...hits.filter((h) => !h.test).slice(0, 3), ...hits.filter((h) => h.test).slice(0, 2)],
  };
}

export async function investigate(github: GitHub, issue: Ticket) {
  const source = issue.title + "\n" + (issue.body ?? "");
  const keys = [...terms(source)].slice(0, 16);
  const { count, hits } = await code(github, keys, source);
  const links = await related(github, issue.number, keys, source, hits);

  const link = (hit: Hit) =>
    `[${hit.path}#L${hit.line}](${github.web}/blob/${github.sha}/${hit.path}#L${hit.line})`;

  const focus = hits.find((h) => !h.test);
  const test = hits.find((h) => h.test);

  const expected = /\bexpected(?: result)?[\s:=-]+(?:HTTP|status)[\s:=-]+([1-5]\d\d)\b/i.exec(
    source,
  )?.[1];

  const actual =
    /\b(?:actual|observed)(?: result)?[\s:=-]+(?:HTTP|status)[\s:=-]+([1-5]\d\d)\b/i.exec(
      source,
    )?.[1];

  const report = `[report](${github.web}/issues/${issue.number})`;
  const observed = actual ? `the reported HTTP ${actual}` : "the reported behavior";
  const goal = expected ? `HTTP ${expected}` : "the maintainer-confirmed expected behavior";

  return [
    "## Implementation research",
    "",
    `Static inspection at [${github.sha.slice(0, 8)}](${github.web}/commit/${github.sha}). I checked ${count} source and test files. No code ran and the cause is unconfirmed.`,
    "",
    "### Code evidence",
    "",
    ...(hits.length
      ? hits.map(
          (hit) =>
            `- ${link(hit)} — ${hit.exact ? "path named in the report" : "matching terms in the source"}${hit.test ? " (possible regression test)" : ""}.`,
        )
      : ["No strong code match in the scanned files."]),
    "",
    "### Related issues and pull requests",
    "",
    ...(links.length ? links : ["No strong match among recent updates or local references."]),
    "",
    "### Reproduction plan",
    "",
    `1. Build a minimal local fixture from the ${report} using synthetic data and no live credentials.`,
    focus
      ? `2. Exercise the path around ${link(focus)} and record whether it produces ${observed}.`
      : `2. Identify the entry point and capture ${observed} before changing the code.`,
    `3. Compare with a passing input on the same revision${test ? ` using ${link(test)} as a starting point` : ""}.`,
    "",
    "### Open questions",
    "",
    focus
      ? "- Which input first reaches this path on a failing revision?"
      : "- Which entry point or file should we investigate?",
    expected
      ? `- Should ${goal} apply to all inputs or just the reported case?`
      : "- What observable result should the minimal fixture produce?",
    "",
    "### Proposed acceptance criteria",
    "",
    `- [ ] A regression test${test ? ` near ${link(test)}` : ""} captures ${observed} on the affected revision.`,
    `- [ ] The same case verifies ${goal} after the change. The passing control and adjacent tests still pass.`,
  ].join("\n");
}
