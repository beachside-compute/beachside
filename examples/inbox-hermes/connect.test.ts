import { expect, test } from "bun:test";
import { connect } from "./connect";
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
