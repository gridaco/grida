import { expect, test } from "@playwright/test";

test("Continue with Google preserves the return path through the OAuth callback", async ({
  page,
}) => {
  const next = "/workspace?tab=files&sort=name";
  await page.goto(`/sign-in?${new URLSearchParams({ next })}`);
  test.skip(
    new URL(page.url()).pathname === "/insiders/auth/basic",
    "Disable insiders auth to exercise the default sign-in page"
  );

  // Stop the handoff in the browser, even if the destination changes.
  await page.route("**/*", (route) =>
    route.request().isNavigationRequest()
      ? route.fulfill({ status: 204 })
      : route.continue()
  );
  const [navigation] = await Promise.all([
    page.waitForRequest((request) => request.isNavigationRequest()),
    page.getByRole("button", { name: "Continue with Google" }).click(),
  ]);

  const authorize = new URL(navigation.url());
  expect(authorize.pathname).toBe("/auth/v1/authorize");
  expect(authorize.searchParams.get("provider")).toBe("google");
  const callback = new URL("http://localhost:3000/auth/callback");
  callback.searchParams.set("next", next);
  expect(authorize.searchParams.get("redirect_to")).toBe(callback.href);
});
