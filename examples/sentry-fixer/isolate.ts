import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export type TestResult = "passed" | "assertion-failed" | "inconclusive";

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

    return await new Promise<TestResult>((resolve, reject) => {
      const child = spawn("/usr/bin/timeout", args, {
        signal,
        cwd: folder,
        env: {},
        stdio: ["ignore", "pipe", "ignore"],
      });

      let output = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (output.length < 65536) output += chunk;
      });
      child.once("error", reject);
      child.once("close", (code) => {
        if (output.length >= 65536 || !/^# tests [1-9]\d*$/m.test(output))
          return resolve("inconclusive");

        if (code === 0 && /^# fail 0$/m.test(output) && /^# pass [1-9]\d*$/m.test(output))
          return resolve("passed");

        if (code === 1 && /^# fail 1$/m.test(output) && output.includes("ERR_ASSERTION"))
          return resolve("assertion-failed");
        resolve("inconclusive");
      });
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
