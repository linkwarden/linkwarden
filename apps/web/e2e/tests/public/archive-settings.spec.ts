import { Page } from "@playwright/test";
import { expect, test } from "../../index";
import { auth, createUser, TestUser } from "@/e2e/data/api";

async function login(page: Page, user: TestUser) {
  await page.goto("/login");
  await page.getByTestId("username-input").fill(user.username);
  await page.getByTestId("password-input").fill("password");
  await page.getByTestId("submit-login-button").click();
  await expect(page.getByTestId("dashboard-wrapper")).toBeVisible();
}

const archiveSection = (page: Page) =>
  page.locator('div:has(> div > p:text-is("Archive Settings"))');

const saveArchiveSettings = async (page: Page, user: TestUser) => {
  const saved = page.waitForResponse(
    (res) =>
      res.url().endsWith(`/api/v1/users/${user.id}`) &&
      res.request().method() === "PUT"
  );
  await archiveSection(page)
    .getByRole("button", { name: "Save Changes" })
    .click();
  expect((await saved).ok()).toBeTruthy();
};

test.describe("Archive settings", () => {
  test("saves the formats to preserve, and shows them after a reload", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, "archive-formats");
    await login(page, user);
    await page.goto("/settings/preference");

    const pdf = archiveSection(page).getByLabel("PDF", { exact: true });
    await expect(pdf).toBeChecked();
    await pdf.uncheck();
    await saveArchiveSettings(page, user);

    await page.reload();
    await expect(
      archiveSection(page).getByLabel("PDF", { exact: true })
    ).not.toBeChecked();
    const res = await request.get(`/api/v1/users/${user.id}`, {
      headers: auth(user),
    });
    expect((await res.json()).response.archiveAsPDF).toBe(false);
  });

  test("only offers to save once something changed", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, "archive-save-button");
    await login(page, user);
    await page.goto("/settings/preference");

    const save = archiveSection(page).getByRole("button", {
      name: "Save Changes",
    });
    const pdf = archiveSection(page).getByLabel("PDF", { exact: true });

    await expect(save).toBeDisabled();
    await pdf.uncheck();
    await expect(save).toBeEnabled();
    await pdf.check();
    await expect(save).toBeDisabled();

    const hide = archiveSection(page).getByLabel("Hide cookies and ads");
    await hide.uncheck();
    await expect(save).toBeEnabled();
    await hide.check();
    await expect(save).toBeDisabled();
  });

  test("Hide cookies and ads is on for a new account, below the tag rules, and stays as saved", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, "archive-hide-ads");
    const hideSetting = async () =>
      (
        await (
          await request.get(`/api/v1/users/${user.id}`, {
            headers: auth(user),
          })
        ).json()
      ).response.hideCookieBannersAndAds;

    await login(page, user);
    await page.goto("/settings/preference");
    const hide = archiveSection(page).getByLabel("Hide cookies and ads");

    await expect(hide).toBeChecked();
    const tagRules = await archiveSection(page)
      .getByText("Preservation rules by tag")
      .boundingBox();
    const checkbox = await hide.boundingBox();
    expect(checkbox!.y).toBeGreaterThan(tagRules!.y);

    await hide.uncheck();
    await saveArchiveSettings(page, user);
    expect(await hideSetting()).toBe(false);

    await page.reload();
    await expect(
      archiveSection(page).getByLabel("Hide cookies and ads")
    ).not.toBeChecked();

    // Saving another section leaves it alone
    await page.getByLabel("Prevent duplicate links").check();
    await page
      .locator('div:has(> div > p:text-is("Link Settings"))')
      .getByRole("button", { name: "Save Changes" })
      .click();
    await expect(page.getByText("Settings Applied!")).toBeVisible();
    expect(await hideSetting()).toBe(false);

    await archiveSection(page).getByLabel("Hide cookies and ads").check();
    await saveArchiveSettings(page, user);
    expect(await hideSetting()).toBe(true);
  });
});
