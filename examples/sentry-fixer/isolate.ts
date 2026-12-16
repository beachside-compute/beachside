import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export type TestResult = "passed" | "assertion-failed" | "inconclusive";

const outputLimit = 65536;

export function testOutcome(code: number | null, output: string, stderr: boolean): TestResult {
  if (code !== 0 && code !== 1) throw new Error("Isolated test runner failed");

  if (output.length >= outputLimit) return "inconclusive";

  if (!/^# tests [1-9]\d*$/m.test(output)) {
    if (stderr || code !== 0) throw new Error("Isolated test runner did not produce a test report");

    return "inconclusive";
  }

  if (code === 0 && /^# fail 0$/m.test(output) && /^# pass [1-9]\d*$/m.test(output))
    return "passed";

  if (code === 1 && /^# fail 1$/m.test(output) && output.includes("ERR_ASSERTION"))
    return "assertion-failed";

  return "inconclusive";
}

export async function testProject(
  files: Record<string, string>,
  tests: string[],
  signal: AbortSignal,
): Promise<TestResult> {
  const folder = await mkdtemp(join(tmpdir(), "fixer-"));

  try {
    for (const [path, content] of Object.entries(files)) {
      if (!/^(?:package\.json|(?:src|test)\/(?:[\w-]+\/)*[\w.-]+\.m?js)$/.test(path))
        throw new Error("Unexpected file");
      const full = join(folder, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content, { flag: "wx" });
    }

    if (
      !tests.length ||
      tests.some((path) => !path.startsWith("test/") || !Object.hasOwn(files, path))
    )
      throw new Error("Unexpected test");

    const args = [
      "--kill-after=2",
      "15",
      "/usr/bin/prlimit",
      "--cpu=10",
      "--nproc=64",
      "--as=2147483648",
      "--fsize=1048576",
      "--",
      "/usr/bin/bwrap",
      "--unshare-all",
      "--new-session",
      "--die-with-parent",
      "--clearenv",
      "--cap-drop",
      "ALL",
      "--ro-bind",
      "/usr",
      "/usr",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib64",
      "/lib64",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--size",
      "16777216",
      "--tmpfs",
      "/tmp",
      "--ro-bind",
      folder,
      "/workspace",
      "--chdir",
      "/workspace",
      "/usr/bin/node",
      "--test",
      "--test-reporter=tap",
      "--test-concurrency=1",
      ...tests,
    ];

    let output = "";
    let stderr = false;

    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn("/usr/bin/timeout", args, {
        signal,
        cwd: folder,
        env: {},
        stdio: ["ignore", "pipe", "pipe"],
      });

      child.stderr.on("data", () => {
        stderr = true;
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (output.length < outputLimit) output += chunk.slice(0, outputLimit - output.length);
      });
      child.once("error", reject);
      child.once("close", resolve);
    });

    return testOutcome(code, output, stderr);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
