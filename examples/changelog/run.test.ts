import { expect, spyOn, test } from "bun:test";
import { NonzeroExitError } from "beachside";
import type { ExecInput, ExecOutput } from "beachside";
import { DEFAULT_MODEL, selectGateway } from "../pr-review/gateway";
import { HOME, INSTALL_STEPS, PATH, PI, PI_VERSION, type Box } from "../pr-review/shared";
import { draftWithPi, piArgv } from "./run";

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

const prompt = "Draft the changelog from /tmp/changelog-input.json.";

const input = '{"weekOf":"2026-01-09","mergedPullRequests":[]}';

const decision = '{"userVisible":false}\n';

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
  expect(PI_VERSION).toBe("1.6.0");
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
      [
        (args) => args[0] === "cat" && args[1] === "/tmp/changelog-decision.json",
        output(0, decision),
      ],
      [(args) => args[0] === "cat" && args[1] === "/tmp/changelog-entry.md", output(1)],
    ]);

    const drafted = await draftWithPi(posted.box, selectGateway({}), prompt, input, signal);

    expect(drafted.decisionText).toBe(decision);
    expect(drafted.entryText).toBeNull();
    expect(quiet[1]).not.toHaveBeenCalledWith("done\n");

    const pi = posted.calls.find((call) => isPi(call.argv));

    expect(pi?.input?.cwd).toBe(HOME);
    expect(pi?.input?.env).toEqual({ PATH, PI_TELEMETRY: "0" });
    expect(JSON.stringify(pi?.input?.env)).not.toContain("GITHUB_TOKEN");
    expect(JSON.stringify(pi?.input?.env)).not.toContain("GH_TOKEN");

    const written = posted.calls.find((call) => call.argv[2]?.includes("changelog-input.json"));

    expect(written?.input?.stdin).toBe(input);
    expect(posted.calls[0]?.argv[0]).toBe("test");
  } finally {
    quiet[0].mockRestore();
    quiet[1].mockRestore();
  }
});

test("a failed Pi run does not invent a decision", async () => {
  const quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(process.stderr, "write").mockReturnValue(true),
  ];

  try {
    const failed = fakeBox([
      [(args) => args[0] === "test", output(0)],
      [isPi, output(2, "", "model failed\n")],
    ]);

    await expect(draftWithPi(failed.box, selectGateway({}), prompt, input, signal)).rejects.toThrow(
      "Pi exited with 2",
    );
  } finally {
    quiet[0].mockRestore();
    quiet[1].mockRestore();
  }
});
