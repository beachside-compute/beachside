import { expect, test } from "bun:test";
import { testOutcome, testProject } from "./isolate";
import { AccessDenied } from "./queue";
import { event, fixture, type Options } from "./upstreams.fixture";

test("require a production event from the right issue, time and project before sharing source", async () => {
  for (const options of [
    { project: "222" },
    { env: "dev" },
    { date: "2024-01-02T12:00:00Z" },
    { response: 404 },
    { filename: "src/../label.mjs" },
  ]) {
    const f = fixture(options);
    expect(await f.run()).toEqual({ state: "unconfirmed-event" });
    expect(f.models()).toBe(0);
    expect(f.writes).toEqual([]);
  }

  const regression = fixture({ tests: ["inconclusive"] });
  await regression.run({ ...event, kind: "regressed" });
  expect(regression.attempts[0]).toEndWith("/events/latest/");
});

test("stop on expired credentials, repository identity changes and unverified checkout bytes", async () => {
  for (const options of [{ response: 401 }, { denied: true }]) {
    const f = fixture(options);
    await expect(f.run()).rejects.toThrow(AccessDenied);
    expect(f.writes).toEqual([]);
  }

  for (const options of [{ differentRepo: true }, { mismatch: true }]) {
    const f = fixture(options);
    await expect(f.run()).rejects.toThrow();
    expect(f.models()).toBe(0);
    expect(f.writes).toEqual([]);
  }
});

test("require a reproduced error, passing fix and unchanged base, and constrain model edits", async () => {
  const cases: [Options, "not-reproduced" | "tests-failed" | "needs-review"][] = [
    [{ tests: ["passed"] }, "not-reproduced"],
    [{ tests: ["inconclusive"] }, "not-reproduced"],
    [{ tests: ["assertion-failed", "assertion-failed"] }, "tests-failed"],
    [{ tests: ["assertion-failed", "passed", "inconclusive"] }, "tests-failed"],
    [{ changedBase: true }, "needs-review"],
    [{ unsafe: true }, "needs-review"],
    [{ content: "{}" }, "needs-review"],
    [{ content: '{"path":' }, "needs-review"],
    [{ content: "not a proposal" }, "needs-review"],
    [{ truncated: true }, "needs-review"],
  ];

  for (const [options, state] of cases) {
    const f = fixture(options);
    expect(await f.run()).toEqual({ state });
    expect(f.writes).toEqual([]);
  }
});

test("verify one draft after a lost response and reconcile a later retry from a fresh worker", async () => {
  const url = "https://github.com/acme/web/pull/81";
  const f = fixture({ loseAck: true });
  expect(await f.run()).toEqual({ state: "verified", url });
  expect(await f.read()).toEqual({ state: "existing", url });
  expect(await f.run()).toEqual({ state: "existing", url });
  expect(f.models()).toBe(1);
  expect(f.writes).toEqual(["/git/trees", "/git/commits", "/git/refs", "/pulls"]);

  for (const options of [{ hidden: true }, { wrongSha: true }, { changedAfterWrite: true }]) {
    const uncertain = fixture(options);
    expect(await uncertain.run()).toEqual({ state: "unknown" });
    expect(uncertain.writes.filter((path) => path === "/pulls")).toHaveLength(1);
  }
});

test("a branch without a PR cannot be overwritten after a partial publication", async () => {
  const f = fixture({ noPull: true });
  expect(await f.run()).toEqual({ state: "unknown" });
  expect(await f.read()).toEqual({ state: "unknown" });
  expect(await f.run()).toEqual({ state: "unknown" });
  expect(f.models()).toBe(1);
  expect(f.writes).toEqual(["/git/trees", "/git/commits", "/git/refs", "/pulls"]);
});

test("publish the regression's own test and stop on an open fix for the same issue", async () => {
  const f = fixture();
  expect((await f.run({ ...event, kind: "regressed" })).state).toBe("verified");
  expect((await f.read()).state).toBe("existing");
  expect(await f.run()).toEqual({ state: "needs-review" });
  expect(f.models()).toBe(1);
  expect(f.writes.filter((path) => path === "/pulls")).toHaveLength(1);
});

test("reject invalid test paths and separate wrapper failures from test results", async () => {
  const signal = new AbortController().signal;
  await expect(testProject({ "src/../bad.js": "" }, ["test/a.js"], signal)).rejects.toThrow(
    "Unexpected file",
  );
  await expect(testProject({ "src/a.js": "" }, ["src/a.js"], signal)).rejects.toThrow(
    "Unexpected test",
  );

  for (const code of [null, 1, 124, 125, 126, 127])
    expect(() => testOutcome(code, "", true)).toThrow("Isolated test runner");

  const report = "TAP version 13\n# tests 1\n# pass 0\n# fail 1\n";
  expect(testOutcome(1, report + "SyntaxError", false)).toBe("inconclusive");
  expect(testOutcome(1, report + "code: 'ERR_ASSERTION'", false)).toBe("assertion-failed");
  expect(testOutcome(0, "# tests 1\n# pass 1\n# fail 0", false)).toBe("passed");
});
