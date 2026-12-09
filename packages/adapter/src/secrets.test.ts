import { expect, test } from "bun:test";
import {
  envWithSecretPlaceholders,
  redactSecrets,
  secretHeadersByHost,
  secretRules,
  secretsProblem,
  type SecretBinding,
  type SecretSupport,
} from "./secrets";

const HEADER: SecretSupport = {
  delivery: "header",
  basicAuth: true,
  wildcardHosts: false,
  maxSecrets: 1,
};

const binding = (env: string, value: string, rules = secretRules({ for: "openai" })) =>
  ({ env, value, rules }) satisfies SecretBinding;

test("a preset and the same host in hosts count once; a conflicting header is refused", () => {
  expect(secretRules({ for: "openai", hosts: ["api.openai.com"] })).toEqual([
    { host: "api.openai.com", header: { name: "authorization", format: "bearer" } },
  ]);
  expect(() => secretRules({ for: "openai", hosts: ["api.openai.com"], format: "raw" })).toThrow(
    "two ways",
  );
});

test("secretsProblem enforces limits, wildcards and header conflicts", () => {
  const one = [binding("A", "a")];
  expect(secretsProblem(HEADER, one)).toBeNull();
  expect(secretsProblem(undefined, one)).toContain("unsupported");
  expect(secretsProblem(HEADER, [...one, binding("B", "b")])).toContain("at most 1");
  expect(secretsProblem({ ...HEADER, maxSecrets: 4 }, [...one, binding("B", "b")])).toContain(
    "Two secrets",
  );
  expect(
    secretsProblem(HEADER, [binding("A", "a", secretRules({ hosts: ["*.example.com"] }))]),
  ).toContain("wildcard");
  expect(
    secretsProblem({ ...HEADER, basicAuth: false }, [
      binding("A", "a", secretRules({ for: "github" })),
    ]),
  ).toContain("Basic auth");
});

test("header helpers build values per host, placeholders and redaction", () => {
  const bindings = [binding("GH", "tok", secretRules({ for: "github" }))];

  expect(secretHeadersByHost(bindings)).toEqual(
    new Map([
      ["api.github.com", { authorization: "Bearer tok" }],
      ["github.com", { authorization: `Basic ${btoa("x-access-token:tok")}` }],
    ]),
  );
  expect(envWithSecretPlaceholders({ MODE: "x" }, bindings)).toEqual({
    MODE: "x",
    GH: "beachside:GH",
  });
  expect(redactSecrets(`bad Bearer tok and ${btoa("x-access-token:tok")}`, bindings)).toBe(
    "bad [secret] and [secret]",
  );
});
