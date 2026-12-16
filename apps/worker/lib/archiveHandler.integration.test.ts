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
import { readFile } from "@linkwarden/filesystem";
import archiveHandler from "./archiveHandler";
import handleMonolith from "./preservationScheme/handleMonolith";
import clearCookieBanners from "./preservationScheme/clearCookieBanners";
import {
  getAdBlocker,
  hideAds,
  removeAdElements,
} from "./preservationScheme/hideAds";

// No browser, network or files here: the page is a stand-in that shows the html
// a test gives it, and what the handlers write to disk goes nowhere
vi.mock("@linkwarden/filesystem", () => ({
  createFolder: vi.fn(),
  createFile: vi.fn(),
  readFile: vi.fn(),
  removeFiles: vi.fn(),
}));
vi.mock("./fetchHeaders", () => ({
  default: vi.fn(async () => new Headers({ "content-type": "text/html" })),
}));
vi.mock("./protectPageRequests", () => ({ default: vi.fn() }));
// Records the html it's given instead of running monolith
vi.mock("./preservationScheme/handleMonolith", () => ({
  default: vi.fn(async () => {}),
}));
// Clears the stand-in page's banner, when it has one
vi.mock("./preservationScheme/clearCookieBanners", () => ({
  default: vi.fn(async (page: { clearBanner?: () => void }) => {
    page.clearBanner?.();
    return Boolean(page.clearBanner);
  }),
}));
// Hands out a stand-in for the downloaded ad lists
vi.mock("./preservationScheme/hideAds", () => ({
  getAdBlocker: vi.fn(async () => ({})),
  hideAds: vi.fn(),
  removeAdElements: vi.fn(async () => 0),
}));
vi.mock("@linkwarden/lib/ssrf", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@linkwarden/lib/ssrf")>()),
  assertUrlIsSafeForServerSideFetch: vi.fn(),
}));

const createdUserIds: number[] = [];

const ensureTestEnv = async () => {
  await import("dotenv/config");

  if (!process.env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL must be set to run integration tests for archiveHandler."
    );
  }

  vi.stubEnv("NODE_ENV", "test");
  delete process.env.MEILI_HOST;
  delete process.env.DISABLE_BROWSER;
  delete process.env.DISABLE_PRESERVATION;
  delete process.env.TEXT_CONTENT_LIMIT;
};

// A link whose owner keeps only the formats in `archiveAs`
const createTestLink = async (
  archiveAs: {
    readable?: boolean;
    monolith?: boolean;
    hideCookieBannersAndAds?: boolean;
  } = {}
) => {
  const suffix = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const user = await prisma.user.create({
    data: {
      username: `archive_handler_test_${suffix}`,
      email: `archive_handler_test_${suffix}@example.com`,
      archiveAsScreenshot: false,
      archiveAsMonolith: archiveAs.monolith ?? false,
      archiveAsPDF: false,
      archiveAsReadable: archiveAs.readable ?? false,
      archiveAsWaybackMachine: false,
      hideCookieBannersAndAds: archiveAs.hideCookieBannersAndAds ?? true,
    },
  });
  createdUserIds.push(user.id);

  const collection = await prisma.collection.create({
    data: { name: "Archive test", ownerId: user.id, createdById: user.id },
  });

  const { id } = await prisma.link.create({
    data: {
      url: "https://example.com/article",
      name: "Article",
      collectionId: collection.id,
      createdById: user.id,
      collectionOrder: 1,
      // Already has one, so no screenshot is taken for it
      preview: "unavailable",
    },
  });

  return prisma.link.findUniqueOrThrow({
    where: { id },
    include: { tags: true, collection: { include: { owner: true } } },
  });
};

// Stands in for the browser, with a page that shows `html`, then `loaded` once
// it has finished loading, `cleared` once its cookie banner is cleared and
// `scrolled` once scrolled through, when given. Code the handler runs in the
// page runs against the html shown at the time.
const browserShowing = (
  html: string,
  {
    loaded,
    cleared,
    scrolled,
    neverLoads,
  }: {
    loaded?: string;
    cleared?: string;
    scrolled?: string;
    neverLoads?: boolean;
  } = {}
) => {
  let shown = html;
  let finishedLoading = false;

  const page = {
    goto: vi.fn(),
    setContent: vi.fn(async (html: string) => {
      shown = html;
    }),
    ...(cleared && {
      clearBanner: () => {
        shown = cleared;
      },
    }),
    waitForLoadState: vi.fn(async (state: string) => {
      if (neverLoads) throw new Error("Timeout 10000ms exceeded.");
      if (state === "load" && loaded && !finishedLoading) shown = loaded;
      if (state === "load") finishedLoading = true;
    }),
    content: vi.fn(async () => shown),
    evaluate: vi.fn(async (inPage: () => unknown, arg?: unknown) => {
      // Scrolling through the page is the one call given an argument
      if (arg !== undefined) {
        if (scrolled) shown = scrolled;
        return;
      }

      vi.stubGlobal(
        "document",
        new JSDOM(shown, { virtualConsole: new VirtualConsole() }).window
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
    newContext: vi.fn(async () => ({
      newPage: vi.fn(async () => page),
      close: vi.fn(async () => {}),
    })),
  } as unknown as Browser;
};

beforeAll(async () => {
  await ensureTestEnv();
  await prisma.$connect();
});

afterEach(async () => {
  vi.mocked(handleMonolith).mockClear();
  vi.mocked(clearCookieBanners).mockClear();
  vi.mocked(getAdBlocker).mockClear();
  vi.mocked(hideAds).mockClear();
  vi.mocked(removeAdElements).mockClear();
  vi.unstubAllEnvs();
  vi.stubEnv("NODE_ENV", "test");

  for (const id of createdUserIds.splice(0, createdUserIds.length)) {
    await prisma.user.delete({ where: { id } }).catch(() => {});
  }
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe.sequential("archiveHandler integration", () => {
  // An emoji is two UTF-16 units, so a plain cut keeps half of it, which the
  // database refuses
  it("saves a meta description whose 500-character cut lands in an emoji, and finishes the archive", async () => {
    const link = await createTestLink();
    const description = "d".repeat(499) + "😀 and more";

    await archiveHandler(
      link,
      browserShowing(
        `<html><head><meta name="description" content="${description}"></head><body><p>Hello</p></body></html>`
      )
    );

    const saved = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(saved.metaDescription).toBe("d".repeat(499));
    expect(saved.lastPreserved).not.toBeNull();
  });

  it("saves reader text cut to TEXT_CONTENT_LIMIT, wherever the cut lands in an emoji", async () => {
    const article = `<html><head><title>Emoji</title></head><body><article><h1>Emoji</h1><p>${"😀".repeat(
      1200
    )}</p></article></body></html>`;

    // Whatever comes before the emoji in the reader text, one of two limits a
    // unit apart cuts through one
    for (const limit of [1000, 1001]) {
      vi.stubEnv("TEXT_CONTENT_LIMIT", String(limit));
      const link = await createTestLink({ readable: true });

      await archiveHandler(link, browserShowing(article));

      const saved = await prisma.link.findUniqueOrThrow({
        where: { id: link.id },
      });
      expect(saved.readable).toBe(
        `archives/${link.collectionId}/${link.id}_readability.json`
      );
      expect(saved.textContent!.length).toBeGreaterThan(limit - 2);
      expect(saved.textContent!.length).toBeLessThanOrEqual(limit);
      expect(saved.textContent).toMatch(/😀$/);
    }
  });

  // Number() of an unset or empty TEXT_CONTENT_LIMIT is NaN or 0, which must
  // mean no limit: a cut at NaN or 0 would save no reader text at all
  it.each([
    { setting: "not set", value: undefined },
    { setting: "empty", value: "" },
    { setting: "0", value: "0" },
    { setting: "not a number", value: "lots" },
  ])(
    "keeps all of the reader text when TEXT_CONTENT_LIMIT is $setting",
    async ({ value }) => {
      if (value !== undefined) vi.stubEnv("TEXT_CONTENT_LIMIT", value);
      const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
      const article = `<html><head><title>Long</title></head><body><article><h1>Long</h1><p>${words} 😀</p></article></body></html>`;
      const link = await createTestLink({ readable: true });

      await archiveHandler(link, browserShowing(article));

      const saved = await prisma.link.findUniqueOrThrow({
        where: { id: link.id },
      });
      expect(saved.textContent).toContain(words);
      expect(saved.textContent).toMatch(/😀\s*$/);
    }
  );

  it("saves reader text for a page with a stylesheet jsdom can't read, without logging the stylesheet", async () => {
    const css = `@layer base{a{color:red}}.card{color:blue;&:hover{color:green}}${".filler{color:red}".repeat(
      500
    )}`;
    const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const article = `<html><head><title>Styled</title><style>${css}</style></head><body><style>${css}</style><article><h1>Styled</h1><p>${words}</p></article></body></html>`;
    const link = await createTestLink({ readable: true });
    const spies = (["error", "warn", "log", "info"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {})
    );

    try {
      await archiveHandler(link, browserShowing(article));

      const logged = spies
        .flatMap((spy) => spy.mock.calls.flat())
        .map(String)
        .join("\n");
      expect(logged).not.toContain("Could not parse CSS stylesheet");
      expect(logged).not.toContain("@layer base");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    const saved = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(saved.readable).toBe(
      `archives/${link.collectionId}/${link.id}_readability.json`
    );
    expect(saved.textContent).toContain(words);
  });
  // #1717: on pages that scripts fill in, the first HTML has no article
  it("reads the page once it has loaded, not the HTML it started with", async () => {
    const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const link = await createTestLink({ readable: true });

    await archiveHandler(
      link,
      browserShowing(
        `<html><head><title>App</title></head><body><div id="root"></div></body></html>`,
        {
          loaded: `<html><head><title>App</title><meta name="description" content="Filled in"></head><body><div id="root"><article><h1>App</h1><p>${words}</p></article></div></body></html>`,
        }
      )
    );

    const saved = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(saved.textContent).toContain(words);
    expect(saved.metaDescription).toBe("Filled in");
  });

  it("still archives a page that never finishes loading", async () => {
    const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const link = await createTestLink({ readable: true });

    await archiveHandler(
      link,
      browserShowing(
        `<html><head><title>Slow</title></head><body><article><h1>Slow</h1><p>${words}</p></article></body></html>`,
        { neverLoads: true }
      )
    );

    const saved = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(saved.textContent).toContain(words);
    expect(saved.lastPreserved).not.toBeNull();
  });

  it("saves the webpage as it is after scrolling through it", async () => {
    const link = await createTestLink({ monolith: true });

    await archiveHandler(
      link,
      browserShowing(
        `<html><body><p>Top</p><img data-src="lazy.jpg"></body></html>`,
        {
          scrolled: `<html><body><p>Top</p><img src="https://example.com/lazy.jpg"></body></html>`,
        }
      )
    );

    expect(handleMonolith).toHaveBeenCalledTimes(1);
    expect(vi.mocked(handleMonolith).mock.calls[0][1]).toContain(
      'src="https://example.com/lazy.jpg"'
    );
  });

  it("clears the cookie banner once the page has loaded, and saves the page without it", async () => {
    const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const banner = `<div id="banner">We use cookies <button>Accept</button></div>`;
    const article = `<article><h1>News</h1><p>${words}</p></article>`;
    const link = await createTestLink({ readable: true, monolith: true });

    await archiveHandler(
      link,
      browserShowing(`<html><body><div id="root"></div></body></html>`, {
        loaded: `<html><body>${banner}${article}</body></html>`,
        cleared: `<html><body>${article}</body></html>`,
      })
    );

    expect(clearCookieBanners).toHaveBeenCalledTimes(1);
    const saved = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(saved.textContent).toContain(words);
    expect(saved.textContent).not.toContain("We use cookies");
    expect(vi.mocked(handleMonolith).mock.calls[0][1]).toContain(words);
    expect(vi.mocked(handleMonolith).mock.calls[0][1]).not.toContain(
      "We use cookies"
    );
  });

  it("leaves an uploaded webpage as the user saved it", async () => {
    const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const uploaded = `<html><body><div id="banner">We use cookies</div><article><h1>Saved</h1><p>${words}</p></article></body></html>`;
    const link = await createTestLink({ readable: true });
    vi.mocked(readFile).mockResolvedValueOnce({
      file: uploaded,
      contentType: "text/html",
      status: 200,
    });

    await archiveHandler(
      { ...link, monolith: `archives/${link.collectionId}/${link.id}.html` },
      browserShowing(`<html><body>Live page</body></html>`, {
        cleared: `<html><body>Cleared live page</body></html>`,
      })
    );

    expect(clearCookieBanners).not.toHaveBeenCalled();
    expect(hideAds).not.toHaveBeenCalled();
    expect(removeAdElements).not.toHaveBeenCalled();
    const saved = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(saved.textContent).toContain(words);
  });

  it("cleans up the live page when an uploaded copy can't be read", async () => {
    const link = await createTestLink({ readable: true });
    vi.mocked(readFile).mockResolvedValueOnce({
      file: "File not found.",
      contentType: "text/plain",
      status: 404,
    });

    await archiveHandler(
      { ...link, monolith: `archives/${link.collectionId}/${link.id}.html` },
      browserShowing(`<html><body><p>Live page</p></body></html>`)
    );

    expect(clearCookieBanners).toHaveBeenCalledTimes(1);
    expect(hideAds).toHaveBeenCalledTimes(1);
    expect(removeAdElements).toHaveBeenCalled();
  });

  it("doesn't count the wait for the ad lists against the browser's time", async () => {
    // 0.6 seconds, read when the handler is loaded
    vi.stubEnv("BROWSER_TIMEOUT", "0.01");
    vi.resetModules();
    const freshHandler = (
      (await import("./archiveHandler.js")) as unknown as {
        default: typeof archiveHandler;
      }
    ).default;
    const ads = await import("./preservationScheme/hideAds.js");
    vi.mocked(ads.getAdBlocker).mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return {} as any;
    });
    const link = await createTestLink({ readable: true });

    await freshHandler(
      link,
      browserShowing(`<html><body><p>Hello</p></body></html>`)
    );

    const saved = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(saved.textContent).toContain("Hello");
  });

  it("hides ads as the page loads, and takes them out before each format is saved", async () => {
    const link = await createTestLink({ readable: true, monolith: true });

    await archiveHandler(
      link,
      browserShowing(`<html><body><p>Hello</p></body></html>`)
    );

    expect(hideAds).toHaveBeenCalledTimes(1);
    // Once before the preview and reader text, once before the webpage
    expect(removeAdElements).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(removeAdElements).mock.invocationCallOrder[1]
    ).toBeLessThan(vi.mocked(handleMonolith).mock.invocationCallOrder[0]);
  });

  it("leaves cookie banners and ads in when the owner turned hiding them off", async () => {
    const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const banner = `<div id="banner">We use cookies <button>Accept</button></div>`;
    const article = `<article><h1>News</h1><p>${words}</p></article>`;
    const link = await createTestLink({
      readable: true,
      monolith: true,
      hideCookieBannersAndAds: false,
    });

    await archiveHandler(
      link,
      browserShowing(`<html><body>${banner}${article}</body></html>`, {
        cleared: `<html><body>${article}</body></html>`,
      })
    );

    expect(clearCookieBanners).not.toHaveBeenCalled();
    expect(getAdBlocker).not.toHaveBeenCalled();
    expect(hideAds).not.toHaveBeenCalled();
    expect(removeAdElements).not.toHaveBeenCalled();
    const saved = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });
    expect(saved.textContent).toContain(words);
    expect(vi.mocked(handleMonolith).mock.calls[0][1]).toContain(
      "We use cookies"
    );
  });
});
