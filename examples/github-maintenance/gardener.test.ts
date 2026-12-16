import { expect, test } from "bun:test";
import { candidates, remove } from "./prune";

const imports = `import { test } from "node:test";
import assert from "node:assert/strict";
`;

const kept = 'test("prefix", () => assert.equal(prefix("abc"), "a"));\n';
const skipped = 'test.skip("old", () => assert.equal(prefix("abc"), "a"));\n';
const expired = "// TODO(drop-after-merge #37): remove the temporary warning\n";
const path = "tests/prefix.test.ts";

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
  }

  expect(await candidates(path, expired, async () => false)).toEqual([]);
});

test("reject a deletion that would join the surrounding statements", async () => {
  const source = imports + kept + "const n = 1\n" + skipped + "(function run(){})()\n";
  const edits = await candidates(path, source, async () => true);
  expect(edits).toHaveLength(1);
  expect(remove(source, edits)).toBeUndefined();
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
