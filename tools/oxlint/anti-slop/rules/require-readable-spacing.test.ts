import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "../../../../");

function reportsSpacing(source: string): boolean {
  const directory = mkdtempSync(join(tmpdir(), "beachside-spacing-"));
  try {
    const file = join(directory, "probe.ts");
    writeFileSync(file, source);
    const result = Bun.spawnSync([join(root, "node_modules/.bin/oxlint"), "--config", join(root, ".oxlintrc.json"), "--format", "json", file], { cwd: root, stdout: "pipe" });
    const stdout = new TextDecoder().decode(result.stdout);
    expect(stdout).not.toContain("Error running JS plugin");
    const output = JSON.parse(stdout) as { diagnostics: Array<{ code: string }> };
    return output.diagnostics.some((diagnostic) => diagnostic.code === "anti-slop(require-readable-spacing)");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("groups adjacent single-line exported bindings", () => {
  expect(reportsSpacing("export const a = 1;\nexport const b = 2;\n")).toBe(false);
});

test("separates a binding with a leading comment", () => {
  expect(reportsSpacing("export const a = 1;\n/** B */\nexport const b = 2;\n")).toBe(true);
});

test("reports missing padding after a global declaration", () => {
  expect(reportsSpacing("declare global { var spacingProbe: string; }\nexport const probe = 1;\n")).toBe(true);
});

test("requires padding after an arrow with a block body and an annotated sibling binding", () => {
  expect(reportsSpacing(`export function fixture() {
  const n: number = 1, callback = () => {};
  process.stdout.write(String(n));
  callback();
}
`)).toBe(true);
});

test("allows an object assignment before an adjacent call", () => {
  expect(reportsSpacing(`export function fixture() {
  let value = { count: 1 };
  value = { count: 2 };
  process.stdout.write(String(value.count));
}
`)).toBe(false);
});
