import { expect, test } from "bun:test";
import { candidates, remove } from "./prune";

const imports = `import { test } from "node:test";
import assert from "node:assert/strict";
`;

const kept = 'test("prefix", () => assert.equal(prefix("abc"), "a"));\n';
const skipped = 'test.skip("old", () => assert.equal(prefix("abc"), "a"));\n';
const expired = "// TODO(drop-after-merge #37): remove the temporary warning\n";
const path = "tests/prefix.test.ts";

test("an uncertain removal is never proposed", async () => {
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
    const edits = await candidates(path, source, async () => true);
    expect(remove(source, edits) ?? source).toBe(source);
  }

  expect(await candidates(path, expired, async () => false)).toEqual([]);
  expect(await candidates(path, expired, async (number) => number === 37)).toMatchObject([
    { line: 1, evidence: { merged: 37 } },
  ]);
});

test("preserve surrounding bytes and line endings", async () => {
  const text = (imports + kept + skipped).replaceAll("\n", "\r\n");
  expect(remove(text, await candidates(path, text, async () => false))).toBe(
    (imports + kept).replaceAll("\n", "\r\n"),
  );
});
