import { expect, test } from "bun:test";
import { connect, taskInput } from "./connect";
import { environment, inspect } from "./operator";
import { fixture } from "./hermes.fixture";

test.skipIf(!process.env.CI && !Bun.which("python3"))(
  "Hermes listener and MCP boundary tests",
  () => {
    const result = Bun.spawnSync(["python3", "-B", "-m", "unittest", "test_receiver"], {
      cwd: import.meta.dir,
      env: { PATH: process.env.PATH, PYTHONNOUSERSITE: "1" },
    });

    expect(result.exitCode, result.stderr.toString()).toBe(0);
  },
);

test("a scoped grant and signed no-expiry delivery survive a second setup", async () => {
  const f = fixture();
  const first = await connect(f.cli, f.options, f.item);
  expect(first).toMatchObject({
    subscription: f.target,
    wakesOnRequest: true,
    host: "[2606:4700::1111]:9443",
    active: true,
    refreshBefore: null,
  });
  expect(JSON.stringify(first)).not.toContain("bci_");
  expect(await connect(f.cli, f.options, f.item)).toEqual(first);
  expect(f.calls.filter((x) => x === "grant" || x === "subscribe")).toEqual(["grant", "subscribe"]);
});

test("ambiguous or empty task inputs are rejected before touching a sandbox", async () => {
  const f = fixture();
  await expect(taskInput({ "instructions-stdin": true, instructions: "first" })).rejects.toThrow(
    "one input",
  );
  await expect(connect(f.cli, { ...f.options, "task-only": true }, f.item)).rejects.toThrow(
    "new task",
  );
  expect(f.calls).toHaveLength(0);
});

test("task-only edits reuse the exact live route without a new preview, reader or verification", async () => {
  const f = fixture();
  const task = { ...f.options, "task-only": true, instructions: "Record a proposed fix." };
  await expect(connect(f.cli, task, f.item)).rejects.toThrow("No matching Hermes subscription");
  expect(f.calls).not.toContain("grant");
  const first = await connect(f.cli, f.options, f.item);
  f.settings.protected = true;
  f.calls.length = 0;
  expect(await connect(f.cli, { ...task, "dry-run": true }, f.item)).toMatchObject({
    grantReader: false,
    subscribe: false,
    setInstructions: true,
    enableListener: false,
  });
  expect(f.settings.task).toBe("");
  const update = await connect(f.cli, task, f.item);
  expect(update).toMatchObject({ subscription: f.target, active: true });
  expect(update.revision).not.toBe(first.revision);
  expect(f.settings.task).toBe(task.instructions);
  expect(JSON.stringify(update)).not.toContain(task.instructions);
  expect(await connect(f.cli, task, f.item)).toEqual(update);
  expect(f.calls).not.toContain("preview");
  expect(f.calls).not.toContain("grant");
  expect(f.calls).not.toContain("subscribe");
  f.item.destinations = [];
  f.calls.length = 0;
  await expect(connect(f.cli, task, f.item)).rejects.toThrow("No active Cloud subscription");
  expect(f.calls).not.toContain("prepare");
});

test("a new callback port needs a new subscription but keeps the inbox reader", async () => {
  const f = fixture();
  await connect(f.cli, f.options, f.item);
  const [reader] = f.item.readers;
  const next = { ...f.options, url: "https://[2606:4700::1111]:9444" };

  f.calls.length = 0;
  await expect(connect(f.cli, next, f.item)).rejects.toThrow("different URL");
  expect(f.calls).not.toContain("prepare");

  f.item.destinations = [];
  expect(await connect(f.cli, { ...next, "dry-run": true }, f.item)).toMatchObject({
    grantReader: false,
    subscribe: true,
  });
  expect(await connect(f.cli, next, f.item)).toMatchObject({
    host: "[2606:4700::1111]:9444",
    reader: reader.label,
    active: true,
  });
  expect(f.calls.filter((x) => x === "grant" || x === "subscribe")).toEqual(["subscribe"]);
});

test("an interrupted subscription reuses the installed grant, without retrying the mutation", async () => {
  const f = fixture();
  f.settings.fail = "challenge";
  await expect(connect(f.cli, f.options, f.item)).rejects.toThrow("signed challenge");
  expect(f.calls.filter((x) => x === "subscribe")).toHaveLength(1);
  f.settings.fail = "";
  expect(await connect(f.cli, f.options, f.item)).toMatchObject({ active: true });
  expect(f.item.readers).toHaveLength(1);
});

test("dry run observes the sandbox only, protected previews never leak headers", async () => {
  const f = fixture();
  expect(await connect(f.cli, { ...f.options, "dry-run": true }, f.item)).toMatchObject({
    dryRun: true,
    grantReader: true,
    subscribe: true,
  });
  f.settings.protected = true;
  await expect(connect(f.cli, f.options, f.item)).rejects.toThrow("provider headers");
  expect(f.calls).not.toContain("prepare");
  expect(
    await connect(f.cli, { ...f.options, url: "https://receiver.example.org" }, f.item),
  ).toMatchObject({ active: true });
});

test("an explicit URL overrides a malformed Hermes public URL", async () => {
  const f = fixture();
  f.settings.base = "http://internal.invalid";
  await expect(connect(f.cli, f.options, f.item)).rejects.toThrow("public HTTPS");
  expect(f.calls).not.toContain("prepare");
  expect(
    await connect(f.cli, { ...f.options, url: "https://public.example.org:9443" }, f.item),
  ).toMatchObject({ active: true, host: "public.example.org:9443" });
});

test("reject mismatched inbox, grant or expiry confirmations", async () => {
  const f = fixture();
  await expect(inspect(f.cli, "another")).rejects.toThrow("different inbox");
  f.settings.fail = "identity";
  await expect(connect(f.cli, f.options, f.item)).rejects.toThrow("confirm grant");
  expect(f.calls).not.toContain("subscribe");
  f.settings.fail = "ttl";
  await expect(connect(f.cli, f.options, f.item)).rejects.toThrow("active subscription");
});

test("Sentry, provider and management access stay separate", () => {
  const env = {
    PATH: "path",
    BEACHSIDE_TOKEN: "manager",
    BEACHSIDE_SANDBOX_TOKEN: "provider",
    SENTRY_AUTH_TOKEN: "admin",
    SENTRY_CLIENT_SECRET: "secret",
    SENTRY_READ_TOKEN: "read",
    BEACHSIDE_INBOX_TOKEN: "reader",
  };

  expect(environment(true, env)).toEqual({ PATH: "path", BEACHSIDE_TOKEN: "manager" });
  expect(environment(false, env)).toEqual({ PATH: "path", BEACHSIDE_TOKEN: "provider" });
});
