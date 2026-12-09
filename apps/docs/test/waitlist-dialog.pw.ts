import { expect, test } from "@playwright/test";

const endpoint = "https://beachsidecompute.com/api/beta-signup";

test("waitlist links open the signup dialog and post where they came from", async ({ page }) => {
  const bodies: unknown[] = [];
  await page.route(endpoint, async (route) => {
    bodies.push(route.request().postDataJSON());
    await route.fulfill({
      headers: { "access-control-allow-origin": "*" },
      json:
        bodies.length === 1
          ? { ok: false, message: "Please enter a valid email address." }
          : { ok: true },
      status: bodies.length === 1 ? 400 : 200,
    });
  });
  await page.goto("/?utm_source=reddit&utm_campaign=bt1");

  const lead = page.locator('a[data-waitlist="lead"]');
  await expect(lead).toHaveAttribute(
    "href",
    /^https:\/\/beachsidecompute\.com\/beta\/.*utm_content=lead#join$/,
  );
  await lead.click();

  const dialog = page.getByRole("dialog", { name: "Join the waitlist" });
  await expect(dialog).toBeVisible();
  await expect(page.getByLabel("Email")).toBeFocused();

  // A click inside the dialog's own box keeps it open.
  await dialog.click({ position: { x: 8, y: 8 } });
  await expect(dialog).toBeVisible();

  await page.getByLabel("Email").fill("a@example.com");
  await page.getByLabel("Email").press("Enter");
  await expect(dialog.getByRole("status")).toHaveText("Please enter a valid email address.");

  await dialog.getByRole("button", { name: "Join waitlist" }).click();
  await expect(dialog.getByRole("status")).toContainText("You're on the list");
  expect(bodies.at(-1)).toEqual({
    email: "a@example.com",
    source: "beachside.run home lead reddit bt1",
    website: "",
  });

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("waitlist links fall back to beachsidecompute.com without JavaScript", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("/");

  await expect(page.locator('a[data-waitlist="band"]')).toHaveAttribute(
    "href",
    /^https:\/\/beachsidecompute\.com\/beta\/.*utm_content=band#join$/,
  );
  await expect(page.locator("dialog.waitlist")).toBeHidden();
  await context.close();
});
