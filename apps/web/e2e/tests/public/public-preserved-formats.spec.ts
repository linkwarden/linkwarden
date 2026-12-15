import { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect, test } from "../../index";
import { auth, createUser, TestUser } from "@/e2e/data/api";

// Read before anything loads @prisma/client, which fills DATABASE_URL in from
// packages/prisma/.env when it's unset and could point these tests at another
// database
const DATABASE_URL = process.env.DATABASE_URL;

const unique = () =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const run = unique();

const names = {
  pdf: `Public report ${run}.pdf`,
  html: `Public page ${run}.html`,
  url: `Public address ${run}`,
};

// The server never fetches localhost, so nothing leaves the machine
const pageUrl = `http://localhost/e2e-public-preserved-${run}`;

const pdfBody = `%PDF-1.4\npublic-${run}\n%%EOF\n`;
const htmlMarker = `public-html-${run}`;
// No address in it, so it's kept as a file of its own
const htmlBody = `<!doctype html><html><head><title>${htmlMarker}</title></head><body><h1>${htmlMarker}</h1></body></html>`;

async function createPublicCollection(
  request: APIRequestContext,
  owner: TestUser
) {
  const name = `e2e-public-preserved-${run}`;

  const created = await request.post("/api/v1/collections", {
    headers: auth(owner),
    data: { name },
  });
  expect(created.ok()).toBeTruthy();
  const { response } = await created.json();

  const shared = await request.put(`/api/v1/collections/${response.id}`, {
    headers: auth(owner),
    data: { id: response.id, name, isPublic: true, members: [] },
  });
  expect(shared.ok()).toBeTruthy();

  return response.id as number;
}

// The same two requests the Upload File modal sends
async function uploadFile(
  request: APIRequestContext,
  owner: TestUser,
  collectionId: number,
  file: {
    name: string;
    type: "pdf" | "monolith";
    format: number;
    mimeType: string;
    body: string;
  }
) {
  const created = await request.post("/api/v1/links", {
    headers: auth(owner),
    data: {
      type: file.type,
      name: file.name,
      collection: { id: collectionId },
    },
  });
  expect(created.ok()).toBeTruthy();
  const { response: link } = await created.json();

  const uploaded = await uploadArchive(request, owner, link.id, file);
  expect(uploaded.ok()).toBeTruthy();

  return link.id as number;
}

function uploadArchive(
  request: APIRequestContext,
  owner: TestUser,
  linkId: number,
  file: { name: string; format: number; mimeType: string; body: string }
) {
  return request.post(`/api/v1/archives/${linkId}?format=${file.format}`, {
    headers: auth(owner),
    multipart: {
      file: {
        name: file.name,
        mimeType: file.mimeType,
        buffer: Buffer.from(file.body),
      },
    },
  });
}

async function setLinksRouteTo(
  userId: number,
  linksRouteTo: "ORIGINAL" | "PDF" | "DETAILS"
) {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });

  try {
    await prisma.user.update({ where: { id: userId }, data: { linksRouteTo } });
  } finally {
    await prisma.$disconnect();
  }
}

async function login(page: Page, user: TestUser) {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto("/login");
  await page.getByTestId("username-input").fill(user.username);
  await page.getByTestId("password-input").fill("password");
  await page.getByTestId("submit-login-button").click();
  await expect(page.getByTestId("dashboard-wrapper")).toBeVisible();
}

async function openPublicCollection(
  page: Page,
  collectionId: number,
  viewMode: "card" | "list" | "masonry" = "card",
  viewport = { width: 1280, height: 1000 }
) {
  await page.addInitScript(
    (mode) => localStorage.setItem("viewMode", mode),
    viewMode
  );
  await page.setViewportSize(viewport);
  await page.goto(`/public/collections/${collectionId}`);
  await expect(page.getByText(names.pdf, { exact: true })).toBeVisible();
}

async function popupFrom(
  page: Page,
  target: Locator,
  { force = false }: { force?: boolean } = {}
) {
  const [popup] = await Promise.all([
    page.waitForEvent("popup"),
    target.click({ force }),
  ]);
  return popup;
}

const card = (page: Page, name: string) =>
  page
    .locator("div.group.rounded-xl")
    .filter({ has: page.getByText(name, { exact: true }) })
    .last();

async function expectPdfShown(viewer: Page, linkId: number) {
  const frame = viewer.locator(
    `iframe[src^="/api/v1/archives/${linkId}?format=2"]`
  );
  // Headless Chromium has no PDF viewer, so the frame never finishes loading
  // and stays hidden: check it's there and what it loads, as whoever is looking
  await expect(frame).toBeAttached();
  const res = await viewer.request.get((await frame.getAttribute("src"))!);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toContain("application/pdf");
  expect((await res.body()).toString()).toBe(pdfBody);
}

async function expectHtmlShown(viewer: Page, linkId: number) {
  await expect(
    viewer
      .frameLocator(`iframe[src^="/api/v1/archives/${linkId}?format=4"]`)
      .getByRole("heading", { name: htmlMarker })
  ).toBeVisible();
}

async function expectViewer(viewer: Page, path: string, format: number) {
  await expect(viewer).toHaveURL(
    (url) => url.pathname === path && url.search === `?format=${format}`
  );
}

test.describe("Preserved formats on a public collection", () => {
  let owner: TestUser;
  let collectionId: number;
  const ids = {} as Record<keyof typeof names, number>;

  test.beforeAll(async ({ request }) => {
    owner = await createUser(request, "public-owner");
    collectionId = await createPublicCollection(request, owner);

    ids.pdf = await uploadFile(request, owner, collectionId, {
      name: names.pdf,
      type: "pdf",
      format: 2,
      mimeType: "application/pdf",
      body: pdfBody,
    });

    ids.html = await uploadFile(request, owner, collectionId, {
      name: names.html,
      type: "monolith",
      format: 4,
      mimeType: "text/html",
      body: htmlBody,
    });

    // A webpage with a PDF of it, which a PDF preference opens
    const created = await request.post("/api/v1/links", {
      headers: auth(owner),
      data: { url: pageUrl, name: names.url, collection: { id: collectionId } },
    });
    expect(created.ok()).toBeTruthy();
    ids.url = (await created.json()).response.id;
    const pdf = await uploadArchive(request, owner, ids.url, {
      name: "page.pdf",
      format: 2,
      mimeType: "application/pdf",
      body: pdfBody,
    });
    expect(pdf.ok()).toBeTruthy();

    await setLinksRouteTo(owner.id, "PDF");
  });

  for (const viewMode of ["card", "list", "masonry"] as const) {
    test(`an anonymous visitor opens an uploaded PDF in the public viewer (${viewMode} view)`, async ({
      page,
    }) => {
      await openPublicCollection(page, collectionId, viewMode);

      const viewer = await popupFrom(
        page,
        page.getByText(names.pdf, { exact: true })
      );

      await expectViewer(viewer, `/public/preserved/${ids.pdf}`, 2);
      await expectPdfShown(viewer, ids.pdf);
    });

    test(`an anonymous visitor opens an uploaded HTML file in the public viewer (${viewMode} view)`, async ({
      page,
    }) => {
      await openPublicCollection(page, collectionId, viewMode);

      const viewer = await popupFrom(
        page,
        page.getByText(names.html, { exact: true })
      );

      await expectViewer(viewer, `/public/preserved/${ids.html}`, 4);
      await expectHtmlShown(viewer, ids.html);
    });
  }

  test("an anonymous visitor opens a URL Link at its address, whatever the owner prefers", async ({
    page,
  }) => {
    await page
      .context()
      .route(pageUrl, (route) =>
        route.fulfill({ contentType: "text/html", body: "<p>original</p>" })
      );
    await openPublicCollection(page, collectionId);

    const opened = await popupFrom(
      page,
      page.getByText(names.url, { exact: true })
    );

    await expect(opened).toHaveURL(pageUrl);
  });

  test("the Link details drawer opens an uploaded file in the public viewer", async ({
    page,
  }) => {
    await openPublicCollection(page, collectionId);

    await card(page, names.html).locator("i.bi-info-circle").click();
    const drawer = page.getByRole("dialog");
    const open = drawer.locator('a[href*="/preserved/"]');
    await expect(open).toHaveCount(1);
    await expect(open).toHaveAttribute(
      "href",
      `/public/preserved/${ids.html}?format=4`
    );

    const viewer = await popupFrom(page, open);
    await expectViewer(viewer, `/public/preserved/${ids.html}`, 4);
    await expectHtmlShown(viewer, ids.html);
  });

  // Where the details open in a drawer from the bottom
  test("an anonymous visitor on a phone opens uploaded files in the public viewer", async ({
    page,
  }) => {
    await openPublicCollection(page, collectionId, "card", {
      width: 375,
      height: 812,
    });

    // Cards can't be dragged on a phone, and dnd-kit marks them aria-disabled,
    // which Playwright takes for a disabled button
    const pdfViewer = await popupFrom(
      page,
      page.getByText(names.pdf, { exact: true }),
      { force: true }
    );
    await expectViewer(pdfViewer, `/public/preserved/${ids.pdf}`, 2);
    await expectPdfShown(pdfViewer, ids.pdf);

    await card(page, names.html)
      .locator("i.bi-info-circle")
      .click({ force: true });
    const drawer = page.getByTestId("mobile-modal-container");
    const open = drawer.locator('a[href*="/preserved/"]');
    await expect(open).toHaveAttribute(
      "href",
      `/public/preserved/${ids.html}?format=4`
    );

    const htmlViewer = await popupFrom(page, open);
    await expectViewer(htmlViewer, `/public/preserved/${ids.html}`, 4);
    await expectHtmlShown(htmlViewer, ids.html);
  });

  test("the format icons on a public card open the public viewer", async ({
    page,
  }) => {
    await openPublicCollection(page, collectionId);

    const icon = card(page, names.url).locator(
      `a[href$="/preserved/${ids.url}?format=2"]`
    );
    await expect(icon).toHaveAttribute(
      "href",
      `/public/preserved/${ids.url}?format=2`
    );

    const viewer = await popupFrom(page, icon);
    await expectViewer(viewer, `/public/preserved/${ids.url}`, 2);
    await expectPdfShown(viewer, ids.url);
  });

  test("the public Link page opens an uploaded file in the public viewer", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.goto(`/public/links/${ids.pdf}`);

    const open = page.locator('a[href*="/preserved/"]');
    await expect(open).toHaveCount(1);
    await expect(open).toHaveAttribute(
      "href",
      `/public/preserved/${ids.pdf}?format=2`
    );

    const viewer = await popupFrom(page, open);
    await expectViewer(viewer, `/public/preserved/${ids.pdf}`, 2);
    await expectPdfShown(viewer, ids.pdf);
  });

  test("a signed-in visitor who prefers PDFs opens a URL Link's PDF in the public viewer", async ({
    page,
    request,
  }) => {
    // Not a member, so only the public viewer can show it
    const visitor = await createUser(request, "public-visitor");
    await setLinksRouteTo(visitor.id, "PDF");
    await login(page, visitor);

    await openPublicCollection(page, collectionId);

    const viewer = await popupFrom(
      page,
      page.getByText(names.url, { exact: true })
    );

    await expectViewer(viewer, `/public/preserved/${ids.url}`, 2);
    await expectPdfShown(viewer, ids.url);
  });

  test("the owner still opens files in the signed-in viewer from their own collection page", async ({
    page,
  }) => {
    await login(page, owner);
    await page.addInitScript(() => localStorage.setItem("viewMode", "card"));
    await page.goto(`/collections/${collectionId}`);
    await expect(page.getByText(names.pdf, { exact: true })).toBeVisible();

    // dnd-kit marks a card aria-disabled where it can't be dragged, which
    // Playwright takes for a disabled button
    const force = { force: true };

    const pdfViewer = await popupFrom(
      page,
      page.getByText(names.pdf, { exact: true }),
      force
    );
    await expectViewer(pdfViewer, `/preserved/${ids.pdf}`, 2);
    await expectPdfShown(pdfViewer, ids.pdf);

    const htmlViewer = await popupFrom(
      page,
      page.getByText(names.html, { exact: true }),
      force
    );
    await expectViewer(htmlViewer, `/preserved/${ids.html}`, 4);
    await expectHtmlShown(htmlViewer, ids.html);

    // Their PDF preference still applies to a webpage
    const urlViewer = await popupFrom(
      page,
      page.getByText(names.url, { exact: true }),
      force
    );
    await expectViewer(urlViewer, `/preserved/${ids.url}`, 2);
    await expectPdfShown(urlViewer, ids.url);
  });
});
