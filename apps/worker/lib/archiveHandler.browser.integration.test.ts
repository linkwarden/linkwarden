import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import { AddressInfo } from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { Browser, chromium } from "playwright";
import { PlaywrightBlocker } from "@ghostery/adblocker-playwright";
import { prisma } from "@linkwarden/prisma";
import archiveHandler from "./archiveHandler";
import { launchBrowser } from "./browser";

// Archives real pages end to end: the archiver's own browser (behind the SSRF
// proxy), monolith, the database and files on disk. Pages come from a local
// server under made-up *.test names, which the SSRF check treats as public
// and sends to 127.0.0.1. Everything else goes through the real check.
vi.mock("@linkwarden/lib/ssrf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@linkwarden/lib/ssrf")>();
  const isTestHost = (hostname: string) =>
    /\.test\.?$/i.test(hostname.replace(/^\[|\]$/g, ""));

  return {
    ...actual,
    resolveHostnameForServerSideFetch: vi.fn(
      async (hostname: string, lookup?: any) =>
        isTestHost(hostname)
          ? [{ address: "127.0.0.1", family: 4 }]
          : actual.resolveHostnameForServerSideFetch(hostname, lookup)
    ),
    assertUrlIsSafeForServerSideFetch: vi.fn(
      async (value: string, options?: any) => {
        const url = new URL(value);
        if (/^https?:$/.test(url.protocol) && isTestHost(url.hostname))
          return url;
        return actual.assertUrlIsSafeForServerSideFetch(value, options);
      }
    ),
    isUrlSafeForServerSideFetch: vi.fn(async (value: string, options?: any) => {
      try {
        if (isTestHost(new URL(value).hostname)) return true;
      } catch {}
      return actual.isUrlSafeForServerSideFetch(value, options);
    }),
  };
});

const hasMonolith = (() => {
  try {
    execFileSync("monolith", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// A solid-colour PNG of the given size
const png = (width: number, height: number, rgb: [number, number, number]) => {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array.from({ length: width }, () => rgb).flat()),
  ]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

type Hit = {
  method: string;
  path: string;
  ua: string;
  at: number;
  headers: http.IncomingHttpHeaders;
};

let server: http.Server;
let origin: string;
let hits: Hit[] = [];
const pages: Record<string, (req: http.IncomingMessage) => string> = {};
let browser: Browser | null = null;
// Stands in for something on the worker's network
const SECRET = "internal-only-response";
let internal: http.Server;
let internalUrl = "";
let internalConnections = 0;
const createdUserIds: number[] = [];
const createdCollectionIds: number[] = [];

// A small list in place of the ad lists the worker downloads
const adBlocker = PlaywrightBlocker.parse(
  ["||ads.test^", "##.ad-slot"].join("\n"),
  { loadNetworkFilters: true, loadCosmeticFilters: true }
);

const storageRoot = () =>
  path.join(process.cwd(), "../..", process.env.STORAGE_FOLDER || "data");

beforeAll(async () => {
  await import("dotenv/config");
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL must be set to run these tests.");
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("SPACES_")) delete process.env[key];
  }
  delete process.env.MEILI_HOST;
  vi.stubEnv("ALLOW_PRIVATE_NETWORK_ACCESS", undefined);
  vi.stubEnv("PROXY", undefined);
  vi.stubEnv("PLAYWRIGHT_WS_URL", undefined);
  vi.stubEnv("DISABLE_BROWSER", undefined);
  vi.stubEnv("DISABLE_PRESERVATION", undefined);
  vi.spyOn(PlaywrightBlocker, "fromLists").mockResolvedValue(adBlocker);

  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    hits.push({
      method: req.method ?? "",
      path: url.pathname + url.search,
      ua: String(req.headers["user-agent"] ?? ""),
      at: Date.now(),
      headers: req.headers,
    });

    // /img/<anything>?w=<width>&color=<r,g,b>&delay=<ms>
    if (url.pathname.startsWith("/img/")) {
      const width = Number(url.searchParams.get("w")) || 10;
      const color = (url.searchParams.get("color") ?? "200,0,0")
        .split(",")
        .map(Number) as [number, number, number];
      setTimeout(
        () => {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(png(width, Math.round(width / 2), color));
        },
        Number(url.searchParams.get("delay")) || 0
      );
      return;
    }

    // Comma-style CDN paths: /cdn/w_<width>,c_fill/<name>.png
    const cdn = url.pathname.match(/^\/cdn\/w_(\d+),c_fill\/[^/]+\.png$/);
    if (cdn) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png(Number(cdn[1]), Number(cdn[1]) / 2, [0, 0, 200]));
      return;
    }

    if (url.pathname === "/to-internal") {
      res.writeHead(302, { location: internalUrl }).end();
      return;
    }

    if (url.pathname === "/poll") {
      res.end("ok");
      return;
    }

    if (url.pathname === "/ad-frame") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>An ad in a frame</p>");
      return;
    }

    const page = pages[url.pathname];
    if (!page) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page(req));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://site.test:${(server.address() as AddressInfo).port}`;

  internal = http.createServer((req, res) => res.end(SECRET));
  internal.on("connection", () => internalConnections++);
  await new Promise<void>((resolve) =>
    internal.listen(0, "127.0.0.1", resolve)
  );
  internalUrl = `http://127.0.0.1:${(internal.address() as AddressInfo).port}/`;

  browser = await launchBrowser().catch(() => null);
});

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => internal.close(() => resolve()));
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  // The archives these tests wrote to disk
  for (const id of createdCollectionIds) {
    for (const folder of [`archives/${id}`, `archives/preview/${id}`]) {
      await fs.rm(path.join(storageRoot(), folder), {
        recursive: true,
        force: true,
      });
    }
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Formats = {
  screenshot?: boolean;
  pdf?: boolean;
  monolith?: boolean;
  readable?: boolean;
  hideCookieBannersAndAds?: boolean;
};

const createLink = async (pagePath: string, formats: Formats) => {
  const suffix = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const user = await prisma.user.create({
    data: {
      username: `archive_browser_test_${suffix}`,
      email: `archive_browser_test_${suffix}@example.com`,
      archiveAsScreenshot: formats.screenshot ?? false,
      archiveAsMonolith: formats.monolith ?? false,
      archiveAsPDF: formats.pdf ?? false,
      archiveAsReadable: formats.readable ?? false,
      archiveAsWaybackMachine: false,
      hideCookieBannersAndAds: formats.hideCookieBannersAndAds ?? true,
    },
  });
  createdUserIds.push(user.id);

  const collection = await prisma.collection.create({
    data: { name: "Archive test", ownerId: user.id, createdById: user.id },
  });
  createdCollectionIds.push(collection.id);

  const { id } = await prisma.link.create({
    data: {
      url: pagePath.startsWith("http") ? pagePath : origin + pagePath,
      name: "Page",
      collectionId: collection.id,
      createdById: user.id,
      collectionOrder: 1,
    },
  });

  return prisma.link.findUniqueOrThrow({
    where: { id },
    include: { tags: true, collection: { include: { owner: true } } },
  });
};

const archive = async (pagePath: string, formats: Formats) => {
  const link = await createLink(pagePath, formats);
  hits = [];
  const started = Date.now();
  let error: unknown = null;
  try {
    await archiveHandler(link, browser!);
  } catch (err) {
    error = err;
  }
  const saved = await prisma.link.findUniqueOrThrow({ where: { id: link.id } });
  const monolithHtml =
    saved.monolith && saved.monolith.startsWith("archives/")
      ? await fs.readFile(path.join(storageRoot(), saved.monolith), "utf8")
      : null;
  return { saved, error, ms: Date.now() - started, monolithHtml };
};

// Opens an archived webpage with no network at all, the way a viewer sees
// it, and returns what each <img> shows
const viewOffline = async (html: string) => {
  const viewer = await chromium.launch();
  try {
    const context = await viewer.newContext({ offline: true });
    await context.route("**/*", (route) => route.abort());
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load" });
    return await page.evaluate(() =>
      Array.from(document.images).map((img) => ({
        id: img.id,
        naturalWidth: img.naturalWidth,
        currentSrc: img.currentSrc.slice(0, 40),
      }))
    );
  } finally {
    await viewer.close();
  }
};

// A banner no autoconsent rule knows; its buttons run `onChoose`
const banner = (onChoose: string) => `
  <div id="notice" style="position: fixed; bottom: 0; left: 0; right: 0;
    padding: 24px; background: white; border-top: 1px solid #ccc">
    <p>We use cookies to improve your experience and to show you
    personalised ads. You can choose which cookies we use.</p>
    <button onclick="${onChoose}">Accept all</button>
    <button onclick="${onChoose}">Reject all</button>
  </div>`;

const tall = (px: number) => `<div style="height: ${px}px">spacer</div>`;

const formatsSaved = (saved: {
  readable: string | null;
  image: string | null;
  pdf: string | null;
  monolith: string | null;
}) => ({
  readable: saved.readable?.startsWith("archives/") ?? false,
  image: saved.image?.startsWith("archives/") ?? false,
  pdf: saved.pdf?.startsWith("archives/") ?? false,
  monolith: saved.monolith?.startsWith("archives/") ?? false,
});

describe.sequential("archiveHandler with a real browser", () => {
  it("archives a page with a cookie banner in every format, without the banner", async (ctx) => {
    if (!browser || !hasMonolith) return ctx.skip();
    pages["/basic"] = (req) => `<html><head><title>Basic</title></head><body>
      <article><h1>A story</h1><p>${"Some words. ".repeat(80)}</p>
      <img id="photo" alt="photo" sizes="400px"
        src="/img/photo-fallback.png?w=1600"
        srcset="/img/photo-400.png?w=400 400w, /img/photo-800.png?w=800 800w, /img/photo-1600.png?w=1600 1600w">
      </article>
      ${
        String(req.headers.cookie).includes("consent=1")
          ? ""
          : banner(
              "document.cookie='consent=1; path=/'; document.getElementById('notice').remove()"
            )
      }</body></html>`;

    const { saved, error, monolithHtml } = await archive("/basic", {
      screenshot: true,
      pdf: true,
      monolith: true,
      readable: true,
    });

    expect(error).toBeNull();
    expect(formatsSaved(saved)).toEqual({
      readable: true,
      image: true,
      pdf: true,
      monolith: true,
    });
    expect(monolithHtml).not.toContain("We use cookies");
    // monolith only fetched the image the browser showed
    const monolithImages = hits.filter(
      (hit) => hit.path.startsWith("/img/") && !/Chrome/.test(hit.ua)
    );
    expect(monolithImages.map((hit) => hit.path)).toEqual([
      "/img/photo-400.png?w=400",
    ]);
    const shown = await viewOffline(monolithHtml!);
    expect(shown.find((img) => img.id === "photo")?.naturalWidth).toBe(400);
  }, 120_000);

  // Consent tools can be set to reload the page once a choice is made
  it.for([0, 1500, 3000])(
    "archives a page that reloads %ims after its cookie banner is answered",
    { timeout: 120_000 },
    async (delay, ctx) => {
      if (!browser || !hasMonolith) return ctx.skip();
      const pagePath = `/reload-${delay}`;
      pages[pagePath] = (req) => `<html><body>
        <article><h1>Reloads</h1><p>${"Text. ".repeat(80)}</p>${tall(
          4000
        )}</article>
        ${
          String(req.headers.cookie).includes("consent=1")
            ? ""
            : banner(
                `document.cookie='consent=1; path=/'; setTimeout(() => location.reload(), ${delay})`
              )
        }</body></html>`;

      const { saved, error, ms } = await archive(pagePath, {
        screenshot: true,
        pdf: true,
        monolith: true,
        readable: true,
      });

      expect(String(error ?? "")).toBe("");
      expect(formatsSaved(saved)).toEqual({
        readable: true,
        image: true,
        pdf: true,
        monolith: true,
      });
      expect(ms).toBeLessThan(60_000);
    }
  );

  // A page that refreshes itself, or a script that moves on to another page
  it("saves the webpage of a page that navigates while it's being scrolled", async (ctx) => {
    if (!browser || !hasMonolith) return ctx.skip();
    pages["/refreshes"] = () => `<html><head>
        <meta http-equiv="refresh" content="4"></head><body>
        <article><h1>Live blog</h1><p>${"Update. ".repeat(80)}</p>${tall(
          20000
        )}</article>
      </body></html>`;

    const { saved, error } = await archive("/refreshes", {
      monolith: true,
      readable: true,
    });

    expect(String(error ?? "")).toBe("");
    expect(formatsSaved(saved)).toMatchObject({
      readable: true,
      monolith: true,
    });
  }, 120_000);

  // The lazysizes pattern: a placeholder in src, the real images in
  // data-srcset until the image is scrolled to
  it.for([0, 3000])(
    "saves the real image of a lazy-loaded image whose download takes %ims",
    { timeout: 120_000 },
    async (delay, ctx) => {
      if (!browser || !hasMonolith) return ctx.skip();
      const pagePath = `/lazy-${delay}`;
      pages[pagePath] = () => `<html><body>
        <article><h1>Lazy</h1>${tall(6000)}
        <img id="lazy" class="lazyload" sizes="400px"
          src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
          data-srcset="/img/lazy-400.png?w=400&delay=${delay} 400w, /img/lazy-800.png?w=800&delay=${delay} 800w">
        </article>
        <script>
          new IntersectionObserver((entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              entry.target.srcset = entry.target.dataset.srcset;
            }
          }).observe(document.getElementById("lazy"));
        </script></body></html>`;

      const { saved, error, monolithHtml } = await archive(pagePath, {
        monolith: true,
      });

      expect(String(error ?? "")).toBe("");
      expect(saved.monolith?.startsWith("archives/")).toBe(true);
      const shown = await viewOffline(monolithHtml!);
      expect(shown.find((img) => img.id === "lazy")?.naturalWidth).toBe(400);
    }
  );

  // Cloudinary-style URLs carry their options after commas.
  // sanitizeHtmlForMonolith splits srcset on every comma, so the image breaks
  // (as it did before keepDisplayedImages)
  it.fails(
    "saves an image whose srcset URLs contain commas",
    async (ctx) => {
      if (!browser || !hasMonolith) return ctx.skip();
      pages["/commas"] = () => `<html><body><article><h1>CDN</h1>
      <img id="cdn" sizes="300px" src="/img/fallback.png?w=50"
        srcset="/cdn/w_300,c_fill/a.png 300w, /cdn/w_600,c_fill/a.png 600w">
      </article></body></html>`;

      const { saved, error, monolithHtml } = await archive("/commas", {
        monolith: true,
      });

      expect(String(error ?? "")).toBe("");
      expect(saved.monolith?.startsWith("archives/")).toBe(true);
      const shown = await viewOffline(monolithHtml!);
      expect(shown.find((img) => img.id === "cdn")?.naturalWidth).toBe(300);
    },
    120_000
  );

  // Sites treat a request that shows it came through a proxy differently
  it("sends a plain http:// site the browser's own headers, with nothing meant for a proxy", async (ctx) => {
    if (!browser) return ctx.skip();
    pages["/headers"] = () => `<html><body><p>Headers</p></body></html>`;

    const { error } = await archive("/headers", { readable: true });

    expect(String(error ?? "")).toBe("");
    const pageRequest = hits.find(
      (hit) => hit.path === "/headers" && hit.method === "GET"
    );
    expect(pageRequest).toBeDefined();
    expect(Object.keys(pageRequest!.headers)).not.toContain("proxy-connection");
  }, 120_000);

  // Before, a site that couldn't be reached failed the archive, and every
  // format was marked unavailable
  it("doesn't save blank archives for an http:// site that's down", async (ctx) => {
    if (!browser || !hasMonolith) return ctx.skip();
    const closed = http.createServer();
    await new Promise<void>((resolve) =>
      closed.listen(0, "127.0.0.1", resolve)
    );
    const deadPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    const { saved } = await archive(`http://dead.test:${deadPort}/`, {
      screenshot: true,
      pdf: true,
      monolith: true,
      readable: true,
    });

    expect(formatsSaved(saved)).toEqual({
      readable: false,
      image: false,
      pdf: false,
      monolith: false,
    });
  }, 120_000);

  it("archives nothing from an internal address an http:// page redirects to", async (ctx) => {
    if (!browser || !hasMonolith) return ctx.skip();
    internalConnections = 0;

    const { saved, monolithHtml } = await archive("/to-internal", {
      screenshot: true,
      pdf: true,
      monolith: true,
      readable: true,
    });

    expect(internalConnections).toBe(0);
    expect(monolithHtml ?? "").not.toContain(SECRET);
    // The browser fails the page, as it would for a site that's down
    expect(formatsSaved(saved)).toEqual({
      readable: false,
      image: false,
      pdf: false,
      monolith: false,
    });
  }, 120_000);

  it("archives a page that never stops polling the network in reasonable time", async (ctx) => {
    if (!browser || !hasMonolith) return ctx.skip();
    pages["/polls"] = () => `<html><body><article><h1>Polls</h1>
      <p>${"Live. ".repeat(80)}</p></article>
      ${banner("document.getElementById('notice').remove()")}
      <script>setInterval(() => fetch("/poll"), 200)</script></body></html>`;

    const { saved, error, ms } = await archive("/polls", {
      screenshot: true,
      monolith: true,
      readable: true,
    });

    expect(String(error ?? "")).toBe("");
    expect(formatsSaved(saved)).toMatchObject({
      readable: true,
      image: true,
      monolith: true,
    });
    expect(ms).toBeLessThan(45_000);
  }, 120_000);
});

describe.sequential("archiveHandler and ads", () => {
  const adsOrigin = () => origin.replace("site.test", "ads.test");

  const pageWithAds = () => `<html><head><title>Ads</title></head><body>
    <article><h1>A story with ads</h1><p>${"Some words. ".repeat(80)}</p>
    <img id="photo" alt="photo" src="/img/photo.png?w=400">
    <div class="ad-slot" id="slot">Sponsored: buy our product</div>
    <img id="offer" alt="offer" src="${adsOrigin()}/img/offer.png?w=300">
    <iframe id="frame" src="${adsOrigin()}/ad-frame"></iframe>
    <p>${"More words. ".repeat(80)}</p></article></body></html>`;

  const adHits = () =>
    hits.filter((hit) => String(hit.headers.host).startsWith("ads.test"));

  const readable = async (saved: { readable: string | null }) =>
    JSON.parse(
      await fs.readFile(path.join(storageRoot(), saved.readable!), "utf8")
    ) as { content: string };

  // Opens an archived webpage with no network at all
  const openOffline = async (html: string) => {
    const viewer = await chromium.launch();
    const context = await viewer.newContext({ offline: true });
    await context.route("**/*", (route) => route.abort());
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load" });
    return { page, close: () => viewer.close() };
  };

  it("archives a page in every format without its ads, letting the browser load them as usual", async (ctx) => {
    if (!browser || !hasMonolith) return ctx.skip();
    pages["/ads"] = pageWithAds;

    const { saved, error, monolithHtml } = await archive("/ads", {
      screenshot: true,
      pdf: true,
      monolith: true,
      readable: true,
    });

    expect(error).toBeNull();
    expect(formatsSaved(saved)).toEqual({
      readable: true,
      image: true,
      pdf: true,
      monolith: true,
    });

    // Nothing was blocked: the browser asked for both ads
    const fromBrowser = adHits().filter((hit) => /Chrome/.test(hit.ua));
    expect(fromBrowser.map((hit) => hit.path)).toEqual(
      expect.arrayContaining(["/img/offer.png?w=300", "/ad-frame"])
    );
    // but monolith didn't, and the copy doesn't name them
    expect(adHits().filter((hit) => !/Chrome/.test(hit.ua))).toEqual([]);
    expect(monolithHtml).not.toContain("ads.test");
    expect((await readable(saved)).content).not.toContain("ads.test");

    // The ad the list hides stays hidden in the copy, with no network
    const { page, close } = await openOffline(monolithHtml!);
    try {
      expect(await page.locator("#slot").isVisible()).toBe(false);
      expect(await page.locator("h1").isVisible()).toBe(true);
      expect(await page.locator("#photo").isVisible()).toBe(true);
    } finally {
      await close();
    }
  }, 120_000);

  it("saves the page with its cookie banner and ads when the owner turned hiding them off", async (ctx) => {
    if (!browser || !hasMonolith) return ctx.skip();
    pages["/kept-as-is"] = () =>
      pageWithAds().replace(
        "</body>",
        `${banner("document.getElementById('notice').remove()")}</body>`
      );

    const { saved, error, monolithHtml } = await archive("/kept-as-is", {
      screenshot: true,
      monolith: true,
      readable: true,
      hideCookieBannersAndAds: false,
    });

    expect(error).toBeNull();
    expect(formatsSaved(saved)).toMatchObject({
      readable: true,
      image: true,
      monolith: true,
    });
    expect(monolithHtml).toContain("We use cookies");
    // monolith downloaded the ad image like the rest of the page
    expect(
      adHits()
        .filter((hit) => !/Chrome/.test(hit.ua))
        .map((hit) => hit.path)
    ).toContain("/img/offer.png?w=300");
    expect((await readable(saved)).content).toContain(
      `${adsOrigin()}/img/offer.png`
    );

    const { page, close } = await openOffline(monolithHtml!);
    try {
      expect(await page.locator("#slot").isVisible()).toBe(true);
      expect(await page.locator("#notice").isVisible()).toBe(true);
    } finally {
      await close();
    }
  }, 120_000);

  it("leaves the ads in a page saved with SingleFile", async (ctx) => {
    if (!browser) return ctx.skip();
    pages["/uploaded"] = () => "<html><body><h1>Live page</h1></body></html>";

    const link = await createLink("/uploaded", { readable: true });
    const upload = `archives/${link.collectionId}/${link.id}.html`;
    await fs.mkdir(path.join(storageRoot(), `archives/${link.collectionId}`), {
      recursive: true,
    });
    await fs.writeFile(path.join(storageRoot(), upload), pageWithAds());
    await prisma.link.update({
      where: { id: link.id },
      data: { monolith: upload },
    });

    hits = [];
    await archiveHandler({ ...link, monolith: upload }, browser!);
    const saved = await prisma.link.findUniqueOrThrow({
      where: { id: link.id },
    });

    expect((await readable(saved)).content).toContain(
      `${adsOrigin()}/img/offer.png`
    );
  }, 120_000);
});
