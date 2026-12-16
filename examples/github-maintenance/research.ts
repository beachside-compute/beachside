import ts from "typescript";
import { z } from "zod";
import type { GitHub } from "./github";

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
    "product design event given first second general example examples team change around running standalone packages repro steps actual expected behavior result issue error fails failed failure return returns status please http https github"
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

function* localReferences(source: string, web: string) {
  for (const match of source.matchAll(/(?:^|[\s(])#([1-9]\d{0,8})\b/g)) yield Number(match[1]);

  for (const match of source.matchAll(
    /https:\/\/github\.com\/[\w-]+\/[\w.-]+\/(?:issues|pull)\/([1-9]\d{0,8})\b/g,
  )) {
    if (match[0].startsWith(web + "/")) yield Number(match[1]);
  }
}

function mentionsIssue(source: string, number: number, web: string) {
  for (const id of localReferences(source, web)) {
    if (id === number) return true;
  }

  return false;
}

async function related(
  github: GitHub,
  number: number,
  keys: string[],
  source: string,
  hits: Hit[],
) {
  const repositoryUrl = `https://api.github.com${github.api}`;

  const page = await github.get(
    "/issues?state=all&sort=updated&direction=desc&per_page=100",
    z.array(ticket).max(100),
  );

  const recent = page.filter((item) => item.repository_url === repositoryUrl);
  const refs = new Set<number>();

  for (const id of localReferences(source, github.web)) {
    if (id !== number) refs.add(id);

    if (refs.size === 5) break;
  }

  for (const id of refs) {
    if (recent.some((item) => item.number === id)) continue;

    const other = await github.reference(`/issues/${id}`, ticket.extend({ number: z.literal(id) }));

    if (other?.repository_url === repositoryUrl) recent.push(other);
  }

  const matches = recent
    .flatMap((item) => {
      if (item.number === number) return [];
      const direct = refs.has(item.number);
      const score = overlap(keys, item.title);

      const mentions = !direct && mentionsIssue(item.body ?? "", number, github.web);

      if (!direct && !mentions && score < 2) return [];
      const kind = item.pull_request ? "PR" : "Issue";
      const url = `${github.web}/${item.pull_request ? "pull" : "issues"}/${item.number}`;

      const reason = direct
        ? "referenced in the report"
        : mentions
          ? "links to this issue"
          : `${score} matching title terms`;

      const state =
        item.state === "closed" && item.pull_request?.merged_at ? "closed, merged" : item.state;

      return [
        {
          number: item.number,
          score: direct ? 100 : mentions ? 50 : score,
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
      z
        .array(z.object({ filename: z.string(), previous_filename: z.string().optional() }))
        .max(100),
    );

    const touched = hits.find((hit) =>
      changes.some(
        (change) => change.filename === hit.path || change.previous_filename === hit.path,
      ),
    );

    const scope = changes.length === 100 ? " I checked the first 100 changed files." : "";
    const evidence = touched ? ` Its diff touches \`${touched.path}\`.` : "";
    lines.push(item.line + evidence + scope);
  }

  return lines;
}

type Hit = {
  path: string;
  line: number;
  score: number;
  exact: boolean;
  test: boolean;
  symbol?: string;
};

function declaration(path: string, text: string, keys: string[]) {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

  const names = file.statements.flatMap((node) => {
    if (ts.isFunctionDeclaration(node) && node.body && node.name) return [node.name];

    if (!ts.isVariableStatement(node)) return [];

    return node.declarationList.declarations.flatMap(({ name, initializer }) =>
      ts.isIdentifier(name) &&
      initializer &&
      (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
        ? [name]
        : [],
    );
  });

  return names
    .flatMap((node) => {
      const symbol = node.text;

      if (!/^[a-zA-Z][a-zA-Z0-9_]{2,47}$/.test(symbol)) return [];
      const score = overlap(keys, symbol);

      if (score < 2 && !keys.includes(symbol.toLowerCase())) return [];

      return [
        { symbol, score, line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1 },
      ];
    })
    .sort((a, b) => b.score - a.score)[0];
}

function namedPaths(source: string, files: { path: string }[]) {
  const named = new Map<string, { score: number; context: string[] }>();

  const pattern =
    /(?<![\w./-])((?:[\w-][\w.-]{0,63}\/){1,12})([\w.-]{1,64}|\{[\w.,-]{1,128}\})\.(ts|js)\b/g;

  let remaining = 16;

  for (const match of source.matchAll(pattern)) {
    const names = match[2].replace(/[{}]/g, "").split(",");

    const context = [
      ...terms(
        source
          .slice(match.index + match[0].length, match.index + match[0].length + 120)
          .split(/[.\n]/, 1)[0],
      ),
    ];

    for (const name of names) {
      if (--remaining < 0) return named;
      const path = match[1] + name + "." + match[3];
      const direct = files.find((item) => item.path === path);
      const matches = direct ? [direct] : files.filter((item) => item.path.endsWith("/" + path));

      if (matches.length === 1)
        named.set(matches[0].path, { score: names.length === 1 ? 150 : 100, context });
    }
  }

  return named;
}

async function code(github: GitHub, keys: string[], source: string) {
  const { files } = await github.files();
  const named = namedPaths(source, files);

  const candidates = files
    .map((file) => {
      const reference = named.get(file.path);

      return { file, reference, score: reference?.score ?? overlap(keys, file.path) };
    })
    .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path, "en"))
    .slice(0, 20);

  const hits: Hit[] = [];
  let count = 0;

  for (const { file, score, reference } of candidates) {
    const exact = Boolean(reference);
    const text = await github.blob(file.sha);

    if (text === undefined) continue;
    count++;
    const fn = declaration(file.path, text, keys);
    const lines = text.split("\n");
    let best = 0;
    let line = 1;

    for (const [i, text] of lines.entries()) {
      const weight = overlap(keys, text) + (reference ? 3 * overlap(reference.context, text) : 0);

      if (weight <= best) continue;
      best = weight;
      line = i + 1;
    }

    if (!fn && !exact && (best === 0 || score + best < 2)) continue;
    hits.push({
      path: file.path,
      score: score + best + (fn?.score ?? 0),
      line: fn?.line ?? line,
      symbol: fn?.symbol,
      exact,
      test: /\.(test|spec)\.[jt]s$|(?:^|\/)tests?\//.test(file.path),
    });
  }

  hits.sort((a, b) => b.score - a.score);

  return {
    count,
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
  const operation = focus?.symbol ? `the \`${focus.symbol}\` function` : "the path";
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
      ? `2. Exercise ${operation} at ${link(focus)} and record whether it produces ${observed}.`
      : `2. Identify the entry point and capture ${observed} before changing the code.`,
    `3. Compare with a passing input on the same revision${test ? ` using ${link(test)} as a starting point` : ""}.`,
    "",
    "### Open questions",
    "",
    focus
      ? `- Which input first reaches ${operation} on a failing revision?`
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
