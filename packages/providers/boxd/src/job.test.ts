import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { awaitJob, jobDirectory, launchJob, terminateJob } from "./job";

// The guest scripts need Linux setsid and GNU tee; boxd guests always have them when used.
const linux = process.platform === "linux" ? test : test.skip;

const run = ([file = "", ...args]: string[]) =>
  Bun.spawn([file, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });

const pid = (directory: string) => Number(readFileSync(`${directory}/pid`, "utf8"));

const alive = (id: number) => {
  try {
    process.kill(id, 0);

    return true;
  } catch {
    return false;
  }
};

const until = async (done: () => boolean) => {
  for (let attempt = 0; attempt < 200 && !done(); attempt++) await Bun.sleep(25);

  return done();
};

linux("a job relays exact output and its exit code, then removes its directory", async () => {
  const directory = jobDirectory();
  const started = performance.now();

  const job = run(
    launchJob(directory, [
      "/bin/sh",
      "-c",
      "printf 'a\\377'; printf 'b c' >&2; exit \"$1\"",
      "sh",
      "7",
    ]),
  );

  expect(await job.exited).toBe(7);
  // The launcher saw both relays finish instead of running into its 3 second bound.
  expect(performance.now() - started).toBeLessThan(2000);
  expect([...new Uint8Array(await new Response(job.stdout).arrayBuffer())]).toEqual([97, 255]);
  expect(await new Response(job.stderr).text()).toBe("b c");
  expect(existsSync(directory)).toBe(false);
});

linux("a job survives its call being ended while it still writes", async () => {
  const directory = jobDirectory();

  const [file = "", ...args] = launchJob(directory, [
    "/bin/sh",
    "-c",
    "while :; do echo tick; sleep 0.01; done",
  ]);

  const call = spawn(file, args, { detached: true, stdio: ["ignore", "pipe", "ignore"] });

  expect(await run(awaitJob(directory)).exited).toBe(0);
  const job = pid(directory);

  // What boxd does when the call is cancelled: end the call's process group, close its pipes.
  process.kill(-call.pid!, "SIGTERM");
  call.stdout.destroy();
  await Bun.sleep(1000);
  expect(alive(job)).toBe(true);

  // Still reachable after its call is gone, and nothing is left behind once it ends.
  expect(await run(terminateJob(directory)).exited).toBe(0);
  expect(await until(() => !alive(job))).toBe(true);
  expect(await until(() => !existsSync(directory))).toBe(true);
  expect(await run(terminateJob(directory)).exited).toBe(3);
});

linux(
  "terminate kills a job that ignores SIGTERM",
  async () => {
    const directory = jobDirectory();

    const job = run(
      launchJob(directory, ["/bin/sh", "-c", "trap '' TERM; while :; do sleep 0.1; done"]),
    );

    expect(await run(awaitJob(directory)).exited).toBe(0);
    expect(await run(terminateJob(directory)).exited).toBe(0);
    expect(await job.exited).toBe(137);
    expect(await run(terminateJob(directory)).exited).toBe(3);
  },
  20_000,
);
