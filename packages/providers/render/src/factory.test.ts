import { expect, test } from "bun:test";
import { Beachside } from "beachside";
import { render, renderAdapter } from "./index";

test("render() binds the same definition the split form uses", () => {
  const bound = render({
    apiKey: "rnd_test_key",
    workspaceId: "tea-testworkspace0001",
    sandboxGroupId: "sbg-testgroup0000001",
    network: "blocked",
  });

  expect(bound.bound).toBe(true);
  expect(bound.name).toBe(renderAdapter.name);
});

test("render() validates config before any provider call", async () => {
  await expect(
    Beachside.connect(
      render({
        apiKey: "rnd_test_key",
        workspaceId: "invalid-workspace-id",
      }),
    ),
  ).rejects.toThrow();
});
