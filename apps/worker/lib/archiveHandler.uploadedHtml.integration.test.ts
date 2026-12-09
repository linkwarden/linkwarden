import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import type { Browser } from "playwright";
import { prisma } from "@linkwarden/prisma";
import archiveHandler from "./archiveHandler";

// What the worker does with a Link that has an address and an uploaded HTML
// file, the way SingleFile uploads them, against a real database
// (DATABASE_URL). Files live in memory and the browser is a stand-in.

const { files } = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));

vi.mock("@linkwarden/filesystem", () => ({
  createFolder: vi.fn(),
  createFile: vi.fn(async ({ filePath, data }) => {
    files.set(filePath, Buffer.isBuffer(data) ? data : Buffer.from(data));
  }),
  readFile: vi.fn(async (filePath: string) => {
    if (!files.has(filePath))
      return {
        file: "File not found.",
        contentType: "text/plain",
        status: 404,
      };
    return {
      file: files.get(filePath),
      contentType: filePath.endsWith(".html")
        ? "text/html"
        : "application/json",
      status: 200,
    };
  }),
  removeFiles: vi.fn(),
}));
vi.mock("./fetchHeaders", () => ({
  default: vi.fn(async () => new Headers({ "content-type": "text/html" })),
}));
vi.mock("./protectPageRequests", () => ({ default: vi.fn() }));
vi.mock("@linkwarden/lib/ssrf", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@linkwarden/lib/ssrf")>()),
  assertUrlIsSafeForServerSideFetch: vi.fn(),
}));

const createdUserIds: number[] = [];

const unique = () =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

// A browser whose page shows `live` once it goes to an address, and whatever
// it's given after that
const browserFor = (live: string) => {
  let html = "";
  const page = {
    goto: vi.fn(async () => {
      html = live;
    }),
    setContent: vi.fn(async (content: string) => {
      html = content;
    }),
    waitForLoadState: vi.fn(async () => {}),
    content: vi.fn(async () => html),
    evaluate: vi.fn(async (inPage: () => unknown) => {
      vi.stubGlobal(
        "document",
        new JSDOM(html, { virtualConsole: new VirtualConsole() }).window
          .document
      );
      try {
        return inPage();
      } finally {
        vi.unstubAllGlobals();
      }
    }),
  };

  return {
    page,
    browser: {
      newContext: vi.fn(async () => ({
        newPage: vi.fn(async () => page),
        close: vi.fn(async () => {}),
      })),
    } as unknown as Browser,
  };
};

const article = (marker: string) =>
  `<!doctype html><html><head><title>${marker}</title></head><body><article><h1>${marker}</h1>${`<p>${marker} paragraph with enough words to count as an article for the reader view. </p>`.repeat(
    12
  )}</article></body></html>`;

beforeAll(async () => {
  await import("dotenv/config");
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL must be set to run these tests.");

  vi.stubEnv("NODE_ENV", "test");
  delete process.env.MEILI_HOST;
  delete process.env.DISABLE_BROWSER;
  delete process.env.DISABLE_PRESERVATION;
  delete process.env.TEXT_CONTENT_LIMIT;
  delete process.env.READABILITY_MAX_BUFFER;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("NODE_ENV", "test");
});

afterAll(async () => {
  for (const id of createdUserIds)
    await prisma.user.delete({ where: { id } }).catch(() => {});
  await prisma.$disconnect();
});

const uploadedLink = async (body: string) => {
  const user = await prisma.user.create({
    data: {
      username: `uploaded_html_${unique()}`,
      email: `uploaded_html_${unique()}@example.com`,
      archiveAsScreenshot: false,
      archiveAsMonolith: true,
      archiveAsPDF: false,
      archiveAsReadable: true,
      archiveAsWaybackMachine: false,
    },
  });
  createdUserIds.push(user.id);

  const collection = await prisma.collection.create({
    data: { name: "Uploaded html", ownerId: user.id, createdById: user.id },
  });

  const { id } = await prisma.link.create({
    data: {
      name: "Uploaded html",
      url: "https://example.com/saved-article",
      collectionId: collection.id,
      createdById: user.id,
      collectionOrder: 1,
      // Already has one, so no screenshot is taken for it
      preview: "unavailable",
      clientSide: true,
    },
  });

  const path = `archives/${collection.id}/${id}.html`;
  files.set(path, Buffer.from(body));
  await prisma.link.update({ where: { id }, data: { monolith: path } });

  return {
    path,
    load: () =>
      prisma.link.findUniqueOrThrow({
        where: { id },
        include: { tags: true, collection: { include: { owner: true } } },
      }),
  };
};

describe("archiveHandler, an uploaded HTML file with an address", () => {
  it("makes the other formats from the file, not the live page, and keeps the file", async () => {
    const link = await uploadedLink(article("saved-copy"));
    const { browser, page } = browserFor(article("live-page"));

    await archiveHandler(await link.load(), browser);

    expect(page.goto).toHaveBeenCalledWith(
      "https://example.com/saved-article",
      expect.anything()
    );
    expect(page.setContent).toHaveBeenCalledWith(
      article("saved-copy"),
      expect.anything()
    );

    const after = await link.load();
    expect(after.monolith).toBe(link.path);
    expect(after.textContent).toContain("saved-copy paragraph");
    expect(after.textContent).not.toContain("live-page");
    expect(after.lastPreserved).not.toBeNull();
    expect(after.type).toBe("url");
  });
});
