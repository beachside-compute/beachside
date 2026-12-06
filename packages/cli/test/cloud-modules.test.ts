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
  "board-cloud.ts — org boards, including the sign-in those commands use",
  "cloud-store.ts — CloudStateStore record reads and writes",
].join("; ");

/** Line cap and the other cloud modules this file may import. */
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

test("cloud-auth imports config before cloud-store", async () => {
  const text = await readFile(join(src, "cloud-auth.ts"), "utf8");
  const configAt = text.indexOf('from "./config"');
  const storeAt = text.indexOf('from "./cloud-store"');

  expect(
    configAt !== -1 && storeAt !== -1 && configAt < storeAt,
    "cloud-auth.ts must import ./config before ./cloud-store. cloud-store loads the record store, which loads setups, which loads config while SetupName is still initializing. Importing the store first throws ReferenceError: Cannot access 'SetupName' before initialization.",
  ).toBe(true);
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
          `${file} imports ${dependency}. That crosses a responsibility boundary. Keep ${dependency.replace(".ts", "")} in ${dependency}, and limit ${file} to: ${rule.mayImport.join(", ") || "no other cloud modules"}. Jobs: ${jobs}.`,
        );
    }
  }

  expect(problems, problems.join("\n")).toEqual([]);
});
