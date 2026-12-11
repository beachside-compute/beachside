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
  await page.goto("/alternate-2/?utm_source=reddit&utm_campaign=bt1");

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
    source: "beachside.run alternate-2 lead reddit bt1",
    website: "",
  });

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("waitlist links fall back to beachsidecompute.com without JavaScript", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("/alternate-2/");

  await expect(page.locator('a[data-waitlist="band"]')).toHaveAttribute(
    "href",
    /^https:\/\/beachsidecompute\.com\/beta\/.*utm_content=band#join$/,
  );
  await expect(page.locator("dialog.waitlist")).toBeHidden();
  await context.close();
});

for (const [path, source] of [
  ["/", "home"],
  ["/alternate", "alternate"],
]) {
  test(`Cloud beta shares the draft and confirmation on ${path}`, async ({ page }) => {
    const bodies: unknown[] = [];
    await page.route(endpoint, async (route) => {
      bodies.push(route.request().postDataJSON());
      await route.fulfill({ headers: { "access-control-allow-origin": "*" }, json: { ok: true } });
    });
    await page.goto(path + "?utm_source=friends");
    await page.getByRole("link", { name: "Cloud beta", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const email = page.getByLabel("Email address");
    await expect(email).toBeFocused();
    await email.fill("a@example.com");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator("#cloud input[type=email]")).toHaveValue("a@example.com");
    await page.getByRole("button", { name: "Join the beta" }).click();
    await expect(page.locator("#cloud [role=status]")).toContainText("Thanks for signing up");
    expect(bodies).toEqual([
      { email: "a@example.com", source: `beachside.run ${source} lead friends`, website: "" },
    ]);
  });
}

test("alternate terminal and agent examples work with reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/alternate");
  await page.getByRole("button", { name: "Play terminal demo" }).waitFor();
  await page.locator(".keyboard").getByText("Freestyle").click();
  await expect(page.locator(".terminal")).toContainText("--profile freestyle");
  await page.getByRole("button", { name: "Add a persistent Herdr machine" }).click();
  await expect(page.locator(".turn:not([inert]) .request")).toContainText("Install Bun");
  await page.getByText("Use the terminal").click();
  await expect(page.locator(".snippet")).toContainText("beachside skill setup");
});
