import { devices, Locator, Page } from "@playwright/test";
import { expect, test } from "../../index";
import {
  auth,
  createCollection,
  createUser,
  roles,
  TestUser,
} from "@/e2e/data/api";

// Below 640px wide, modals open as a vaul drawer that sits on its own copy of
// Radix Dialog. These check that dropdown menus inside one stay open and can
// be tapped (issue #1409), and that menus elsewhere keep working.

const { defaultBrowserType: _, ...pixel } = devices["Pixel 7"];

const DAY = 24 * 60 * 60 * 1000;

async function login(page: Page, user: TestUser) {
  await page.goto("/login");
  await page.getByTestId("username-input").fill(user.username);
  await page.getByTestId("password-input").fill("password");
  await page.getByTestId("submit-login-button").click();
  await expect(page.getByTestId("dashboard-wrapper")).toBeVisible({
    timeout: 30000,
  });
}

async function openNewTokenModal(page: Page) {
  await page.goto("/settings/access-tokens");
  await page.getByRole("button", { name: "New Access Token" }).click();
  await expect(page.getByText("Create an Access Token")).toBeVisible();
  // Let the drawer finish sliding in
  await page.waitForTimeout(600);
}

const menu = (page: Page) => page.getByRole("menu");
const expiryTrigger = (page: Page) =>
  page.getByRole("button", { name: /Days$|No Expiration$/ });

// A menu that opens and closes within a frame would still pass a retrying
// toBeVisible, so check it's still there a moment later
async function expectMenuToStayOpen(page: Page) {
  await page.waitForTimeout(400);
  expect(await menu(page).isVisible()).toBe(true);
}

async function tapOrClick(locator: Locator, touch: boolean) {
  if (touch) await locator.tap({ timeout: 5000 });
  else await locator.click({ timeout: 5000 });
}

async function tokenExpiry(page: Page, user: TestUser, name: string) {
  const res = await page.request.get("/api/v1/tokens", { headers: auth(user) });
  expect(res.ok()).toBeTruthy();
  const { response } = await res.json();
  const token = response.find((t: { name: string }) => t.name === name);
  expect(token).toBeTruthy();
  return new Date(token.expires).getTime();
}

async function memberRole(
  page: Page,
  owner: TestUser,
  collectionId: number,
  userId: number
) {
  const res = await page.request.get(`/api/v1/collections/${collectionId}`, {
    headers: auth(owner),
  });
  expect(res.ok()).toBeTruthy();
  const { response } = await res.json();
  const member = response.members.find(
    (m: { userId: number }) => m.userId === userId
  );
  return {
    canCreate: member.canCreate,
    canUpdate: member.canUpdate,
    canDelete: member.canDelete,
  };
}

async function openSharingModal(
  page: Page,
  collectionName: string,
  touch: boolean
) {
  await page.goto("/collections");
  const card = page
    .locator("div.relative")
    .filter({ has: page.getByText(collectionName, { exact: true }) })
    .filter({ has: page.locator("i[title='More']") })
    .last();
  await tapOrClick(
    card.getByRole("button").filter({ has: page.locator("i[title='More']") }),
    touch
  );
  await tapOrClick(
    page.getByRole("menuitem", { name: /Share and Collaborate/ }),
    touch
  );
  await expect(page.getByText("Members", { exact: true })).toBeVisible();
  await page.waitForTimeout(600);
}

for (const mode of ["phone", "desktop"] as const) {
  const touch = mode === "phone";

  test.describe(`Dropdowns in modals (${mode})`, () => {
    if (touch) test.use(pixel);
    else test.use({ viewport: { width: 1280, height: 900 } });

    test("picks a token expiry after typing a name", async ({
      page,
      request,
    }) => {
      const user = await createUser(request, "tokens");
      await login(page, user);
      await openNewTokenModal(page);

      const name = `typed-${Date.now()}`;
      const input = page.getByPlaceholder("e.g. For the iOS shortcut");
      await tapOrClick(input, touch);
      await page.keyboard.type(name);
      await expect(input).toBeFocused();

      await tapOrClick(expiryTrigger(page), touch);
      await expectMenuToStayOpen(page);

      await tapOrClick(
        page.getByRole("menuitemradio", { name: "30 Days" }),
        touch
      );
      await expect(menu(page)).toBeHidden();
      await expect(expiryTrigger(page)).toHaveText("30 Days");
      await expect(input).toHaveValue(name);

      const before = Date.now();
      await tapOrClick(
        page.getByRole("button", { name: "Create Access Token" }),
        touch
      );
      await expect(page.getByText("Access Token Created")).toBeVisible();

      const expires = await tokenExpiry(page, user, name);
      expect(Math.abs(expires - (before + 30 * DAY))).toBeLessThan(DAY);
    });

    test("picks a token expiry without touching the name", async ({
      page,
      request,
    }) => {
      const user = await createUser(request, "tokens");
      await login(page, user);
      await openNewTokenModal(page);

      await tapOrClick(expiryTrigger(page), touch);
      await expectMenuToStayOpen(page);
      await tapOrClick(
        page.getByRole("menuitemradio", { name: "No Expiration" }),
        touch
      );
      await expect(expiryTrigger(page)).toHaveText("No Expiration");
      // A press while the old menu is still animating out reopens and closes
      // it again (Radix, everywhere), which no person is fast enough to hit
      await expect(menu(page)).toHaveCount(0);

      // Reopening shows the current choice checked
      await tapOrClick(expiryTrigger(page), touch);
      await expectMenuToStayOpen(page);
      await expect(
        page.getByRole("menuitemradio", { name: "No Expiration" })
      ).toHaveAttribute("aria-checked", "true");
      await tapOrClick(
        page.getByRole("menuitemradio", { name: "90 Days" }),
        touch
      );
      await expect(expiryTrigger(page)).toHaveText("90 Days");
    });

    test("picks a token expiry with the keyboard", async ({
      page,
      request,
    }) => {
      const user = await createUser(request, "tokens");
      await login(page, user);
      await openNewTokenModal(page);

      await expiryTrigger(page).focus();
      await page.keyboard.press("Enter");
      await expectMenuToStayOpen(page);
      await expect(
        page.getByRole("menuitemradio", { name: "7 Days" })
      ).toBeFocused();

      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await expect(
        page.getByRole("menuitemradio", { name: "60 Days" })
      ).toBeFocused();
      await page.keyboard.press("Enter");

      await expect(menu(page)).toBeHidden();
      await expect(expiryTrigger(page)).toHaveText("60 Days");
      await expect(expiryTrigger(page)).toBeFocused();
      // The modal is still open
      await expect(page.getByText("Create an Access Token")).toBeVisible();
    });

    test("closes the menu, not the modal, on a tap elsewhere in it", async ({
      page,
      request,
    }) => {
      const user = await createUser(request, "tokens");
      await login(page, user);
      await openNewTokenModal(page);

      await tapOrClick(expiryTrigger(page), touch);
      await expectMenuToStayOpen(page);

      await tapOrClick(page.getByText("Create an Access Token"), touch);
      await expect(menu(page)).toBeHidden();
      await expect(expiryTrigger(page)).toHaveText("7 Days");

      await page.waitForTimeout(600);
      await expect(page.getByText("Create an Access Token")).toBeVisible();

      // And it opens again
      await tapOrClick(expiryTrigger(page), touch);
      await expectMenuToStayOpen(page);
    });

    test("changes a member's role in the sharing modal", async ({
      page,
      request,
    }) => {
      const owner = await createUser(request, "owner");
      const member = await createUser(request, "member");
      const collection = await createCollection(request, owner, [
        { userId: member.id, ...roles.viewer },
      ]);
      const { response } = await (
        await request.get(`/api/v1/collections/${collection.id}`, {
          headers: auth(owner),
        })
      ).json();

      await login(page, owner);
      await openSharingModal(page, response.name, touch);

      const roleButton = page.getByRole("button", { name: /^Viewer/ });
      await tapOrClick(roleButton, touch);
      await expectMenuToStayOpen(page);
      await tapOrClick(
        page.getByRole("menuitemradio", { name: /^Contributor/ }),
        touch
      );
      await expect(
        page.getByRole("button", { name: /^Contributor/ })
      ).toBeVisible();

      const saved = page.waitForResponse(
        (r) =>
          r.request().method() === "PUT" &&
          r.url().endsWith(`/api/v1/collections/${collection.id}`)
      );
      await tapOrClick(
        page.getByRole("button", { name: "Save Changes" }),
        touch
      );
      expect((await saved).ok()).toBeTruthy();
      expect(await memberRole(page, owner, collection.id, member.id)).toEqual(
        roles.contributor
      );
    });

    test("keeps menus outside modals working", async ({ page, request }) => {
      const user = await createUser(request, "menus");
      await login(page, user);
      await page.goto("/collections");

      await tapOrClick(
        page.locator("button:has(i.bi-chevron-expand)").first(),
        touch
      );
      await expectMenuToStayOpen(page);
      // Not rendered into some drawer
      expect(
        await menu(page).evaluate((el) => !el.closest("[data-vaul-drawer]"))
      ).toBe(true);

      await tapOrClick(
        page.getByRole("menuitemradio", { name: "Name (Z-A)" }),
        touch
      );
      await expect(menu(page)).toBeHidden();
    });
  });
}

test.describe("Dropdowns in modals (phone, edge cases)", () => {
  test.use(pixel);

  test("tapping above the drawer with the menu open closes the modal", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, "tokens");
    await login(page, user);
    await openNewTokenModal(page);

    await expiryTrigger(page).tap();
    await expectMenuToStayOpen(page);

    await page.touchscreen.tap(200, 20);
    await expect(menu(page)).toBeHidden();
    await expect(page.getByText("Create an Access Token")).toBeHidden({
      timeout: 5000,
    });
    expect(
      await page.evaluate(() => document.body.style.pointerEvents)
    ).not.toBe("none");
  });

  test("switching to a wide window with the menu open doesn't break anything", async ({
    page,
    request,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));

    const user = await createUser(request, "tokens");
    await login(page, user);
    await openNewTokenModal(page);

    await expiryTrigger(page).tap();
    await expectMenuToStayOpen(page);

    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(page.getByTestId("modal-container")).toBeVisible();
    await expect(menu(page)).toBeHidden();

    await expiryTrigger(page).click();
    await expectMenuToStayOpen(page);
    await page.getByRole("menuitemradio", { name: "60 Days" }).click();
    await expect(expiryTrigger(page)).toHaveText("60 Days");
    expect(errors).toEqual([]);
  });

  test("a closed modal leaves the page usable", async ({ page, request }) => {
    const user = await createUser(request, "tokens");
    await login(page, user);
    await openNewTokenModal(page);

    await expiryTrigger(page).tap();
    await expectMenuToStayOpen(page);
    await page.getByRole("menuitemradio", { name: "30 Days" }).tap();
    await page.getByRole("button", { name: "Create Access Token" }).tap();
    await expect(page.getByText("Access Token Created")).toBeVisible();

    await page.touchscreen.tap(200, 20);
    await expect(page.getByText("Access Token Created")).toBeHidden({
      timeout: 5000,
    });
    await page.waitForTimeout(600);
    expect(
      await page.evaluate(() => document.body.style.pointerEvents)
    ).not.toBe("none");
    await expect(page.getByRole("menu")).toHaveCount(0);

    // The page behind takes taps again
    await page.getByRole("button", { name: "New Access Token" }).tap();
    await expect(page.getByText("Create an Access Token")).toBeVisible();
  });
});
