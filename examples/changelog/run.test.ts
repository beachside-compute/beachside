import { expect, spyOn, test } from "bun:test";
import { NonzeroExitError } from "beachside";
import type { ExecInput, ExecOutput } from "beachside";
import { DEFAULT_MODEL, selectGateway } from "../pr-review/gateway";
import { HOME, INSTALL_STEPS, PATH, PI, PI_VERSION, type Box } from "../pr-review/shared";
import { draftWithPi, piArgv, releaseNotes } from "./run";

function output(exitCode: number, stdout = "", stderr = ""): ExecOutput {
  return {
    exitCode,
    stdout: new TextEncoder().encode(stdout),
    stderr: new TextEncoder().encode(stderr),
    truncated: false,
    stdoutText: () => stdout,
    stderrText: () => stderr,
    stdoutPreview: () => ({ text: stdout, shortened: false }),
    stderrPreview: () => ({ text: stderr, shortened: false }),
  };
}

function argv(input: ExecInput | readonly string[]): readonly string[] {
  if (Array.isArray(input) || !("command" in input)) return input;

  return input.command.kind === "argv" ? input.command.argv : [input.command.script];
}

type Call = { argv: readonly string[]; input: ExecInput | null };

function fakeBox(rules: [(args: readonly string[]) => boolean, ExecOutput][]) {
  const calls: Call[] = [];

  const box: Box = {
    async exec(input) {
      const args = argv(input);

      calls.push({
        argv: args,
        input: Array.isArray(input) || !("command" in input) ? null : input,
      });

      const result = rules.find(([match]) => match(args))?.[1] ?? output(0);

      if (result.exitCode !== 0) throw new NonzeroExitError(result);

      return result;
    },
  };

  return { box, calls };
}

const signal = new AbortController().signal;

const prompt = "Draft the changelog from /tmp/changelog-notes.md.";

const notes = "+++ b/packages/cli/CHANGELOG.md\n+## 0.29.0";

const entry = "---\ntitle: Suspend sandboxes\ndescription: New commands.\n---\n\nDetail.\n";

test("release notes keep only what changesets added, minus bumps and credits", () => {
  const diff = [
    "diff --git a/packages/cli/CHANGELOG.md b/packages/cli/CHANGELOG.md",
    "--- a/packages/cli/CHANGELOG.md",
    "+++ b/packages/cli/CHANGELOG.md",
    "@@ -2,0 +3,9 @@",
    "+## 0.29.0",
    "+",
    "+- [#372](https://github.com/o/r/pull/372) [`f64cf6c`](https://github.com/o/r/commit/f64cf6c) Thanks [@someone](https://github.com/someone)! - Add `beachside suspend`.",
    "+- Updated dependencies [[`f64cf6c`](https://github.com/o/r/commit/f64cf6c)]:",
    "+  - @beachside/adapter@0.29.0",
    "+No changes in this release.",
    " ## 0.28.0",
  ].join("\n");

  expect(releaseNotes(diff)).toBe(
    [
      "+++ b/packages/cli/CHANGELOG.md",
      "+## 0.29.0",
      "+- [#372](https://github.com/o/r/pull/372) - Add `beachside suspend`.",
    ].join("\n"),
  );
});

function isPi(args: readonly string[]) {
  return args.includes(PI);
}

test("Pi is invoked the same way as pull request review", () => {
  const gateway = selectGateway({});
  const args = piArgv(prompt, `${gateway.id}/${gateway.model}`);

  expect(args).toContain(PI);
  expect(args).toContain("--print");
  expect(args).toContain("--no-session");
  expect(args).toContain("--no-extensions");
  expect(args).toContain("--no-mcp");
  expect(args).toContain("--no-skills");
  expect(args).toContain("--no-context-files");
  expect(args).toContain("read,bash,grep,find,ls");
  expect(args).toContain(`kilo/${DEFAULT_MODEL}`);
  expect(args.at(-1)).toBe(prompt);
  expect(
    INSTALL_STEPS.some((step) =>
      step.script.includes(`@earendil-works/pi-coding-agent@${PI_VERSION}`),
    ),
  ).toBe(true);
});

test("a draft runs Pi outside the repo and reads its files back", async () => {
  const quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(process.stdout, "write").mockReturnValue(true),
  ];

  try {
    const posted = fakeBox([
      [(args) => args[0] === "test", output(0)],
      [isPi, output(0, "done\n")],
      [(args) => args[0] === "cat" && args[1] === "/tmp/changelog-entry.md", output(0, entry)],
      [(args) => args[0] === "cat" && args[1] === "/tmp/changelog-post.txt", output(1)],
    ]);

    const drafted = await draftWithPi(posted.box, selectGateway({}), prompt, notes, signal);

    expect(drafted.entry).toBe(entry);
    expect(drafted.post).toBeNull();
    expect(quiet[1]).not.toHaveBeenCalledWith("done\n");

    const pi = posted.calls.find((call) => isPi(call.argv));

    expect(pi?.input?.cwd).toBe(HOME);
    expect(pi?.input?.env).toEqual({ PATH, PI_TELEMETRY: "0" });
    expect(JSON.stringify(pi?.input?.env)).not.toContain("GITHUB_TOKEN");
    expect(JSON.stringify(pi?.input?.env)).not.toContain("GH_TOKEN");

    const written = posted.calls.find((call) => call.argv[2]?.includes("changelog-notes.md"));

    expect(written?.input?.stdin).toBe(notes);
    expect(posted.calls[0]?.argv[0]).toBe("test");
  } finally {
    quiet[0].mockRestore();
    quiet[1].mockRestore();
  }
});

test("a failed Pi run fails the draft", async () => {
  const quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(process.stderr, "write").mockReturnValue(true),
  ];

  try {
    const failed = fakeBox([
      [(args) => args[0] === "test", output(0)],
      [isPi, output(2, "", "model failed\n")],
    ]);

    await expect(draftWithPi(failed.box, selectGateway({}), prompt, notes, signal)).rejects.toThrow(
      "Pi exited with 2",
    );
  } finally {
    quiet[0].mockRestore();
    quiet[1].mockRestore();
  }
});
