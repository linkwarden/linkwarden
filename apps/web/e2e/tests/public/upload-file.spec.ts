import { Page } from "@playwright/test";
import { expect, test } from "../../index";
import { auth, createUser, TestUser } from "@/e2e/data/api";

const unique = () =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function login(page: Page, user: TestUser) {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto("/login");
  await page.getByTestId("username-input").fill(user.username);
  await page.getByTestId("password-input").fill("password");
  await page.getByTestId("submit-login-button").click();
  await expect(page.getByTestId("dashboard-wrapper")).toBeVisible();
}

async function uploadThroughModal(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer }
) {
  await page.getByRole("button", { name: "More", exact: true }).first().click();
  await page.getByRole("menuitem", { name: /Upload File/ }).click();

  const modal = page.getByTestId("modal-container");
  await modal.locator('input[type="file"]').setInputFiles(file);
  await modal.getByRole("button", { name: "Upload File", exact: true }).click();
}

async function findLink(page: Page, user: TestUser, name: string) {
  // A new user's own links, read from the database whether or not search
  // is set up
  const res = await page.request.get("/api/v1/search", {
    headers: auth(user),
  });
  expect(res.ok()).toBeTruthy();
  const { data } = await res.json();
  return (data.links as any[]).find((link) => link.name === name);
}

const card = (page: Page, name: string) =>
  page
    .locator("div.group.rounded-xl")
    .filter({ has: page.getByText(name, { exact: true }) })
    .last();

test.describe("Upload File", { tag: "@uploads" }, () => {
  test("lists HTML among the file types it takes", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, "uploader");
    await login(page, user);

    await page
      .getByRole("button", { name: "More", exact: true })
      .first()
      .click();
    await page.getByRole("menuitem", { name: /Upload File/ }).click();

    const modal = page.getByTestId("modal-container");
    await expect(modal.locator('input[type="file"]')).toHaveAttribute(
      "accept",
      ".pdf,.png,.jpg,.jpeg,.html,.htm"
    );
    await expect(modal.getByText("PDF, PNG, JPG, HTML (Up to")).toBeVisible();
  });

  test("still turns a PDF into a PDF Link", async ({ page, request }) => {
    const user = await createUser(request, "uploader");
    await login(page, user);

    const name = `report-${unique()}.pdf`;
    await uploadThroughModal(page, {
      name,
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4\nreport\n%%EOF\n"),
    });
    await expect(page.getByText("Created!")).toBeVisible({ timeout: 15000 });

    const link = await findLink(page, user, name);
    expect(link.type).toBe("pdf");
    expect(link.url).toBeNull();
    expect(link.pdf).toMatch(/\.pdf$/);
    expect(link.preview).toBe("unavailable");

    await expect(
      card(page, name).locator("i.bi-file-earmark-pdf").first()
    ).toBeVisible();
  });

  test("turns an HTML file into a webpage Link that opens as the file", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, "uploader");
    await login(page, user);

    const marker = `uploaded-html-${unique()}`;
    const name = `${marker}.html`;
    const body = `<!doctype html><html><head><title>${marker}</title></head><body><article><h1>${marker}</h1><p>${"Some saved text. ".repeat(
      40
    )}</p></article><script>document.title = "ran"</script></body></html>`;

    await uploadThroughModal(page, {
      name,
      mimeType: "text/html",
      buffer: Buffer.from(body),
    });
    await expect(page.getByText("Created!")).toBeVisible({ timeout: 15000 });

    const link = await findLink(page, user, name);
    expect(link.type).toBe("monolith");
    expect(link.url).toBeNull();
    expect(link.monolith).toMatch(new RegExp(`/${link.id}\\.html$`));
    expect(link.preview).toBe("unavailable");

    // The card shows it's an HTML file, with no web address
    const htmlCard = card(page, name);
    await expect(htmlCard.getByText("html", { exact: true })).toBeVisible();
    await expect(htmlCard.locator("i.bi-filetype-html").first()).toBeVisible();

    // Served as the uploaded bytes, sandboxed so its scripts can't run
    const archive = await request.get(`/api/v1/archives/${link.id}?format=4`, {
      headers: auth(user),
    });
    expect(archive.status()).toBe(200);
    expect(archive.headers()["content-type"]).toContain("text/html");
    expect(archive.headers()["content-security-policy"]).toBe("sandbox");
    expect(await archive.text()).toBe(body);

    // Opening it goes to the preserved webpage, not to an empty address
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      htmlCard.getByText(name, { exact: true }).click(),
    ]);
    await expect(popup).toHaveURL(
      new RegExp(`/preserved/${link.id}\\?format=4$`)
    );
  });

  test("gives an HTML file the address it was saved from, like a SingleFile upload", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, "uploader");
    await login(page, user);

    const marker = `saved-page-${unique()}`;
    // The server never fetches localhost, so nothing leaves the machine
    const url = `http://localhost/e2e-${marker}`;
    const body = `<!DOCTYPE html> <html lang="en"><!--
 Page saved with SingleFile 
 url: ${url} 
 saved date: Tue Dec 08 2026 10:00:00 GMT+0000 (Coordinated Universal Time)
--><head><meta charset="utf-8"><title>${marker}</title></head><body><p>Saved copy</p></body></html>`;

    await uploadThroughModal(page, {
      name: "page.html",
      mimeType: "text/html",
      buffer: Buffer.from(body),
    });
    await expect(page.getByText("Created!")).toBeVisible({ timeout: 15000 });

    // Named after the page, not the file
    const link = await findLink(page, user, marker);
    expect(link).toBeTruthy();
    expect(link.url).toBe(url);
    expect(link.type).toBe("url");
    expect(link.monolith).toMatch(new RegExp(`/${link.id}\\.html$`));
    expect(link.clientSide).toBe(true);

    const archive = await request.get(`/api/v1/archives/${link.id}?format=4`, {
      headers: auth(user),
    });
    expect(await archive.text()).toBe(body);

    // The card shows the page's address
    await expect(
      card(page, marker).getByText("localhost", { exact: true })
    ).toBeVisible();
  });

  test("keeps someone outside the collection from reading an uploaded HTML file", async ({
    page,
    request,
  }) => {
    const owner = await createUser(request, "owner");
    const stranger = await createUser(request, "stranger");
    await login(page, owner);

    const name = `private-${unique()}.html`;
    await uploadThroughModal(page, {
      name,
      mimeType: "text/html",
      buffer: Buffer.from("<p>private</p>"),
    });
    await expect(page.getByText("Created!")).toBeVisible({ timeout: 15000 });

    const link = await findLink(page, owner, name);
    const archive = await request.get(`/api/v1/archives/${link.id}?format=4`, {
      headers: auth(stranger),
    });
    expect(archive.ok()).toBeFalsy();
    expect(await archive.text()).not.toContain("private</p>");
  });
});

test.describe("POST /api/v1/links types", { tag: "@uploads" }, () => {
  test("creates an HTML file Link only without an address", async ({
    request,
  }) => {
    const user = await createUser(request, "api");

    const withoutUrl = await request.post("/api/v1/links", {
      headers: auth(user),
      data: { type: "monolith", name: `api-${unique()}` },
    });
    expect(withoutUrl.ok()).toBeTruthy();
    expect((await withoutUrl.json()).response.type).toBe("monolith");

    // With an address the type comes from the address, not the request
    const withUrl = await request.post("/api/v1/links", {
      headers: auth(user),
      data: { type: "monolith", url: `http://localhost/e2e-${unique()}` },
    });
    expect(withUrl.ok()).toBeTruthy();
    expect((await withUrl.json()).response.type).toBe("url");

    const unknown = await request.post("/api/v1/links", {
      headers: auth(user),
      data: { type: "html", name: `api-${unique()}` },
    });
    expect(unknown.status()).toBe(400);
  });
});
