// Mock Google sign-in through Mockatoo's hosted mock Google. Only runs when
// the local stack is configured per scripts/mockatoo-local/README.md.
import { loadEnvFile } from "node:process";
import path from "node:path";
import { test, expect } from "@playwright/test";

// Pick up editor/.env.local so local credentials match the workflow env.
try {
  loadEnvFile(path.join(__dirname, "..", ".env.local"));
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
}

test.skip(
  process.env.NEXT_PUBLIC_GRIDA_USE_MOCKATOO_GOOGLE !== "1",
  "Mock Google sign-in is not enabled"
);

// Each OAuth wait below allows 60 seconds, and `next dev` compiles the callback
// route on first hit, so allow more than the config's 30-second test timeout.
test.setTimeout(180_000);

test("Continue with Google reaches the mock login page", async ({ page }) => {
  await page.goto("/sign-in");
  await page
    .getByRole("button", { name: "Continue with Google" })
    .click({ noWaitAfter: true });
  await expect(page).toHaveURL(
    /^https:\/\/app\.mockatoo\.globalunderdog\.com\//,
    { timeout: 60_000 }
  );
  await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
});

test("signs in with the mock Google account", async ({ page }) => {
  const email = process.env.MOCKATOO_TEST_EMAIL;
  const password = process.env.MOCKATOO_TEST_PASSWORD;
  test.skip(
    !email || !password,
    "Set MOCKATOO_TEST_EMAIL and MOCKATOO_TEST_PASSWORD to run the full sign-in"
  );

  await page.goto("/sign-in");
  await page
    .getByRole("button", { name: "Continue with Google" })
    .click({ noWaitAfter: true });
  await page.getByLabel("Email", { exact: true }).fill(email!);
  await page.getByLabel("Password", { exact: true }).fill(password!);
  await page.getByRole("button", { name: "Log in with password" }).click();
  await page.getByRole("button", { name: "Authorize", exact: true }).click();
  // next dev compiles routes on first hit, so allow generous time to come back
  // through the editor's OAuth callback onto a signed-in page.
  await page.waitForURL(
    (url) =>
      url.origin === "http://localhost:3000" &&
      !url.pathname.startsWith("/auth/callback"),
    { timeout: 60_000 }
  );

  // Prove the session: /sign-in redirects signed-in users to /.
  await page.goto("/sign-in");
  await expect(page).not.toHaveURL(/\/sign-in/, { timeout: 60_000 });
});
