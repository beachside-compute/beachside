import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";

const src = join(import.meta.dir, "../src");

const jobs = [
  "cloud-http.ts — HTTP transport (cloudUrl, callCloud, parseBody)",
  "cloud-auth.ts — sign-in, org credentials, and GitHub Actions OIDC",
  "cloud-state.ts — StateClient wiring for the signed-in org",
  "hosted-broker.ts — hosted broker token minting",
  "cloud-account.ts — login, logout, whoami, and org commands",
  "cloud-fleet.ts — fleet archive",
  "cloud-tokens.ts — org API token commands",
  "board-cloud.ts — org boards, including the sign-in those commands use",
  "cloud-store.ts — CloudStateStore record reads and writes",
].join("; ");

/**
 * Line cap, and the allow-list of other cloud modules this file may import.
 * Importing any other file in `owners` fails; `mayImport` is not a denylist.
 */
type CloudModuleOwner = {
  lines: number;
  mayImport: readonly string[];
};

/** Line caps sit just above today's files. Same-job growth can raise the cap in this test. */
function owner(lines: number, mayImport: readonly string[] = []): CloudModuleOwner {
  return { lines, mayImport };
}

const owners = {
  "cloud-http.ts": owner(140),
  "cloud-auth.ts": owner(520, ["cloud-http.ts", "cloud-store.ts"]),
  "cloud-state.ts": owner(200, ["cloud-http.ts", "cloud-auth.ts"]),
  "hosted-broker.ts": owner(280, ["cloud-http.ts", "cloud-auth.ts"]),
  "cloud-account.ts": owner(660, ["cloud-http.ts", "cloud-auth.ts"]),
  "cloud-fleet.ts": owner(120, ["cloud-state.ts", "cloud-store.ts"]),
  "cloud-tokens.ts": owner(280, ["cloud-http.ts", "cloud-auth.ts"]),
  "board-cloud.ts": owner(540, ["cloud-http.ts", "cloud-auth.ts"]),
  "cloud-store.ts": owner(420),
};

function linesOf(text: string): number {
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function imported(text: string): string[] {
  return [...text.matchAll(/from ["']\.\/([^"']+)["']/g)].map((match) => {
    const specifier = match[1]!;

    return specifier.endsWith(".ts") ? specifier : `${specifier}.ts`;
  });
}

/** Index of a value import of `./specifier`, or -1. `import type` does not initialize the module. */
function valueImportAt(text: string, specifier: string): number {
  const pattern = /import\s+(type\s+)?([\s\S]*?)\s+from\s+["']\.\/([^"']+)["']/g;

  for (const match of text.matchAll(pattern)) {
    const name = match[3]!.replace(/\.ts$/, "");

    if (name !== specifier) continue;

    const bindings = (match[2] ?? "").replace(/[{}]/g, " ").split(",");

    const hasValue = bindings.some((binding) => {
      const trimmed = binding.trim();

      return trimmed.length > 0 && !trimmed.startsWith("type ");
    });

    if (!match[1] && hasValue) return match.index ?? -1;
  }

  return -1;
}

function earliestImport(
  text: string,
  specifiers: readonly string[],
): { specifier: string; at: number } | undefined {
  let found: { specifier: string; at: number } | undefined;

  for (const specifier of specifiers) {
    const at = valueImportAt(text, specifier);

    if (at >= 0 && (found === undefined || at < found.at)) found = { specifier, at };
  }

  return found;
}

test("cloud modules initialize config before the record store", async () => {
  const problems: string[] = [];

  for (const file of Object.keys(owners)) {
    if (file === "cloud-store.ts") continue;

    const text = await readFile(join(src, file), "utf8");
    const store = earliestImport(text, ["cloud-store", "store"]);

    if (!store) continue;

    const primer = earliestImport(text, ["config", "cloud-auth", "cloud-state"]);

    if (!primer || primer.at > store.at)
      problems.push(
        `${file} imports ./${store.specifier} before config is initialized. Import ./config, ./cloud-auth, or ./cloud-state first. cloud-store loads the record store, which loads setups, which loads config while SetupName is still initializing, and that throws ReferenceError: Cannot access 'SetupName' before initialization.`,
      );
  }

  expect(problems, problems.join("\n")).toEqual([]);
});

test("cloud.ts stays split by responsibility", async () => {
  const path = join(src, "cloud.ts");

  const exists = await stat(path).then(
    () => true,
    () => false,
  );

  expect(
    exists,
    `packages/cli/src/cloud.ts is back. It was split so login, OIDC, the hosted broker, state, fleet archive, and org boards could not pile into one file again. Move the code to the module that owns that job: ${jobs}.`,
  ).toBe(false);
});

test("cloud modules only import the jobs they are allowed to depend on", async () => {
  const present = await readdir(src);
  const problems: string[] = [];

  for (const file of present) {
    const watched =
      file.startsWith("cloud-") || file === "hosted-broker.ts" || file === "board-cloud.ts";

    if (watched && !Object.hasOwn(owners, file))
      problems.push(
        `${file} is a new Beachside Cloud module. Put the behavior in the existing owner (${jobs}), and register a new file here only when it is a separate responsibility.`,
      );
  }

  for (const [file, rule] of Object.entries(owners)) {
    const text = await readFile(join(src, file), "utf8");
    const count = linesOf(text);

    if (count > rule.lines)
      problems.push(
        `${file} is ${count} lines, over its ${rule.lines}-line cap. Do not absorb another job. Put the new code in the module that owns it (${jobs}). Raise this cap only when the same job grew.`,
      );

    for (const dependency of imported(text)) {
      if (Object.hasOwn(owners, dependency) && !rule.mayImport.includes(dependency))
        problems.push(
          `${file} may not import ${dependency}; allowed: ${rule.mayImport.join(", ") || "none"}. Put that behavior in the module that owns it (${jobs}).`,
        );
    }
  }

  expect(problems, problems.join("\n")).toEqual([]);
});
