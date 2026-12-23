import { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect, test } from "../../index";
import { auth, createUser, TestUser } from "@/e2e/data/api";

const unique = () =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const LONG_URL = `https://www.example.com/story.php?story_fbid=pfbid0${"aB3xK9".repeat(
  20
)}&id=100063601833604`;

const descriptions = {
  "Long URL": LONG_URL,
  "Long URL in a sentence": `See this post: ${LONG_URL} for the details.`,
  "One long word": "x".repeat(500),
  "Regular words": "A description with regular words that wraps at the spaces.",
};

type Name = keyof typeof descriptions;

async function createPublicCollection(
  request: APIRequestContext,
  owner: TestUser
) {
  const name = `e2e-masonry-${unique()}`;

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

  for (const [name, description] of Object.entries(descriptions)) {
    // The server never fetches localhost URLs, so creating links makes no outbound requests.
    const link = await request.post("/api/v1/links", {
      headers: auth(owner),
      data: {
        url: `http://localhost/e2e-masonry-${unique()}`,
        name,
        description,
        collection: { id: response.id },
      },
    });
    expect(link.ok()).toBeTruthy();
  }

  return response.id as number;
}

async function open(page: Page, collectionId: number, columns: number) {
  await page.addInitScript((columns) => {
    localStorage.setItem("viewMode", "masonry");
    localStorage.setItem("columns", String(columns));
  }, columns);
  await page.goto(`/public/collections/${collectionId}`);
  await expect(page.getByText("Regular words", { exact: true })).toBeVisible();
}

const card = (page: Page, name: Name) =>
  page
    .locator("div.group.rounded-xl")
    .filter({ has: page.getByText(name, { exact: true }) })
    .last();

const description = (page: Page, name: Name) =>
  card(page, name).getByText(descriptions[name], { exact: true });

// An element's own box stays inside the card even when its text doesn't, so
// this measures the text
const textBox = (locator: Locator) =>
  locator.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { left, right, bottom } = range.getBoundingClientRect();
    return { left, right, bottom };
  });

test.describe("Descriptions in the masonry view", () => {
  let collectionId: number;

  test.beforeAll(async ({ request }) => {
    const owner = await createUser(request, "owner");
    collectionId = await createPublicCollection(request, owner);
  });

  for (const { width, columns } of [
    { width: 1280, columns: 0 },
    { width: 1280, columns: 8 },
    { width: 375, columns: 0 },
  ]) {
    test(`Keeps long text inside the card (${width}px, ${
      columns || "automatic"
    } columns)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1000 });
      await open(page, collectionId, columns);

      for (const name of Object.keys(descriptions) as Name[]) {
        const box = (await card(page, name).boundingBox())!;
        const text = await textBox(description(page, name));

        expect(text.left, name).toBeGreaterThanOrEqual(box.x);
        expect(text.right, name).toBeLessThanOrEqual(box.x + box.width);
        expect(text.bottom, name).toBeLessThanOrEqual(box.y + box.height);
      }
    });
  }

  test("Wraps regular words at the spaces", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1000 });
    await open(page, collectionId, 0);

    const { lines, brokenWords } = await description(
      page,
      "Regular words"
    ).evaluate((element) => {
      // Hyphenation would split words too, on purpose
      (element as HTMLElement).style.hyphens = "manual";

      const text = element.firstChild as Text;
      const range = document.createRange();
      range.selectNodeContents(element);
      const lines = new Set(
        Array.from(range.getClientRects(), (rect) => Math.round(rect.top))
      ).size;

      const brokenWords = Array.from(text.data.matchAll(/\S+/g))
        .filter((word) => {
          range.setStart(text, word.index!);
          range.setEnd(text, word.index! + word[0].length);
          return range.getClientRects().length > 1;
        })
        .map((word) => word[0]);

      return { lines, brokenWords };
    });

    expect(lines).toBeGreaterThan(1);
    expect(brokenWords).toEqual([]);
  });

  test("Leaves the cards below clear of a long description", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 1000 });
    await open(page, collectionId, 1);

    const boxes = await Promise.all(
      (Object.keys(descriptions) as Name[]).map(
        async (name) => (await card(page, name).boundingBox())!
      )
    );
    boxes.sort((a, b) => a.y - b.y);

    for (let i = 1; i < boxes.length; i++)
      expect(boxes[i].y).toBeGreaterThanOrEqual(
        boxes[i - 1].y + boxes[i - 1].height
      );
  });
});
