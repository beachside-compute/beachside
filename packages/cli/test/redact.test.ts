import { expect, test } from "bun:test";
import { redact, registerSecret } from "../src/output";

test("redact removes a registered secret and its URL-encoded form", () => {
  const secret = "sk_live/abc+def=ghi";
  registerSecret(secret);

  expect(redact(`key ${secret} sent`)).toBe("key [redacted] sent");
  expect(redact(`?token=${encodeURIComponent(secret)}`)).toBe("?token=[redacted]");
});

test.each([
  ["test-key!", "dGVzdC1rZXkh", ""],
  ["secret-äé", "c2VjcmV0LcOkw6k", "="],
  ["sk_live/abc+def=ghi", "c2tfbGl2ZS9hYmMrZGVmPWdoaQ", "=="],
])("redact removes base64 credentials with or without padding (%s)", (secret, base64, padding) => {
  registerSecret(secret);

  expect(redact(`Authorization: Basic ${base64}`)).toBe("Authorization: Basic [redacted]");
  expect(redact(`Authorization: Basic ${base64}${padding}`)).toBe(
    `Authorization: Basic [redacted]${padding}`,
  );
});

test("redact leaves short values alone, so a region or a flag is never mangled", () => {
  registerSecret("us");
  expect(redact("region us-east")).toBe("region us-east");
});
