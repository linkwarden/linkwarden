import fs from "fs";
import path from "path";
import { Page } from "@playwright/test";
import { expect, test } from "../../index";
import { auth, createUser, TestUser } from "@/e2e/data/api";

// The user's language is German, so the page is read with the German strings
const de = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../../../public/locales/de/common.json"),
    "utf8"
  )
);

async function readAccount(
  request: Parameters<typeof createUser>[0],
  user: TestUser
) {
  const response = await request.get("/api/v1/users/me", {
    headers: auth(user),
  });
  expect(response.ok()).toBeTruthy();
  return (await response.json()).response;
}

// Every save on the preference page sends a PUT to the user
async function saveSection(page: Page, user: TestUser) {
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/v1/users/${user.id}`) &&
      response.request().method() === "PUT"
  );
  await page
    .getByRole("button", {
      name: de.save_changes,
      exact: true,
      disabled: false,
    })
    .click();
  expect((await saved).status()).toBe(200);
}

// Loaded from the avatar file, not the placeholder with the user's initial
async function expectAvatarShown(page: Page, user: TestUser) {
  await expect
    .poll(() =>
      page
        .locator("img")
        .evaluateAll(
          (images, avatarPath) =>
            images.some(
              (image) =>
                new URL((image as HTMLImageElement).src).pathname ===
                  avatarPath &&
                (image as HTMLImageElement).complete &&
                (image as HTMLImageElement).naturalWidth > 0
            ),
          `/api/v1/avatar/${user.id}`
        )
    )
    .toBe(true);
}

test.describe("Preference settings", () => {
  test("Saving the archive and link sections keeps the language and avatar", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, "preferences");

    // Picks German and uploads an avatar the way the account page does
    await page.goto("/login");
    const avatar = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 16;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#c0392b";
      context.fillRect(0, 0, 16, 16);
      return canvas.toDataURL("image/jpeg");
    });
    const setUp = await request.put(`/api/v1/users/${user.id}`, {
      headers: auth(user),
      data: { username: user.username, locale: "de", image: avatar },
    });
    expect(setUp.ok()).toBeTruthy();

    const before = await readAccount(request, user);
    expect(before.locale).toBe("de");
    expect(before.image).toBe(`uploads/avatar/${user.id}.jpg`);

    await page.getByTestId("username-input").fill(user.username);
    await page.getByTestId("password-input").fill("password");
    await page.getByTestId("submit-login-button").click();
    await expect(page.getByTestId("dashboard-wrapper")).toBeVisible();

    await page.goto("/settings/preference");
    await expect(
      page.getByText(de.archive_settings, { exact: true })
    ).toBeVisible();
    await expectAvatarShown(page, user);

    await page.getByLabel(de.pdf, { exact: true }).click();
    await saveSection(page, user);

    await page.getByLabel(de.prevent_duplicate_links, { exact: true }).click();
    await saveSection(page, user);

    const after = await readAccount(request, user);
    expect(after).toMatchObject({
      locale: "de",
      image: `uploads/avatar/${user.id}.jpg`,
      archiveAsPDF: !before.archiveAsPDF,
      preventDuplicateLinks: !before.preventDuplicateLinks,
    });

    const avatarFile = await request.get(`/api/v1/avatar/${user.id}`, {
      headers: auth(user),
    });
    expect(avatarFile.ok()).toBeTruthy();
    expect(avatarFile.headers()["content-type"]).toContain("image/jpeg");

    // Still German, with the avatar, after loading the page again
    await page.reload();
    await expect(
      page.getByText(de.archive_settings, { exact: true })
    ).toBeVisible();
    await expectAvatarShown(page, user);
  });
});
