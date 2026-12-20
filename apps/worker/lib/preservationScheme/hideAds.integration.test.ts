import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { AddressInfo } from "node:net";
import { Browser, Frame, chromium } from "playwright";
import { PlaywrightBlocker } from "@ghostery/adblocker-playwright";
import { getDefaultContextOptions, launchBrowser } from "../browser";
import { hideAds, removeAdElements } from "./hideAds";

// Runs a real Chromium (skipped where none is installed) with a small filter
// list in place of the downloaded ones.

const ARCHIVED_URL = "https://archived.example/";

const blocker = PlaywrightBlocker.parse(
  [
    "||ads.example^",
    // An ad company's own site
    "||listed.example^",
    "||imgads.example^$image",
    "##.ad-slot",
  ].join("\n"),
  { loadNetworkFilters: true, loadCosmeticFilters: true }
);

describe("hideAds", () => {
  let browser: Browser | null = null;

  beforeAll(async () => {
    vi.stubEnv("ALLOW_PRIVATE_NETWORK_ACCESS", undefined);
    vi.stubEnv("PROXY", undefined);
    vi.stubEnv("PLAYWRIGHT_WS_URL", undefined);
    browser = await launchBrowser().catch(() => null);
  });

  afterAll(async () => {
    await browser?.close();
    vi.unstubAllEnvs();
  });

  // The archived page and its frames, served without the network
  const open = async (html: string, url = ARCHIVED_URL) => {
    const context = await browser!.newContext(getDefaultContextOptions());
    const served: string[] = [];
    await context.route(/^https:\/\/[a-z]+\.example\//, (route) => {
      served.push(route.request().url());
      return route.fulfill({
        contentType: "text/html",
        body: route.request().url() === url ? html : "<p>ad</p>",
      });
    });

    const failed: string[] = [];
    const page = await context.newPage();
    page.on("requestfailed", (request) => failed.push(request.url()));

    hideAds(page, blocker);
    const response = await page.goto(url);
    await page.waitForLoadState("load");
    await page.waitForTimeout(1000);

    return { context, page, response, served, failed };
  };

  it("lets every request through, ads included", async (ctx) => {
    if (!browser) return ctx.skip();

    const { context, page, response, served, failed } = await open(`
      <h1>article</h1>
      <iframe src="https://archived.example/ad-frame"></iframe>
      <img src="https://ads.example/banner.png">
    `);

    expect(response?.status()).toBe(200);
    expect(await page.textContent("h1")).toBe("article");
    expect(served).toEqual(
      expect.arrayContaining([
        ARCHIVED_URL,
        "https://archived.example/ad-frame",
        "https://ads.example/banner.png",
      ])
    );
    expect(failed).toEqual([]);
    await context.close();
  });

  it("hides the elements the list names", async (ctx) => {
    if (!browser) return ctx.skip();

    const { context, page } = await open(`
      <div class="ad-slot" id="ad">ad</div>
      <div class="story" id="story">story</div>
    `);

    expect(await page.locator("#ad").isVisible()).toBe(false);
    expect(await page.locator("#story").isVisible()).toBe(true);
    await context.close();
  });

  // A bot check or consent tool that moves on to the real page, served slowly
  // enough that the page is shown before its content arrives
  it("hides ads on a page it's sent on to", async (ctx) => {
    const server = http.createServer(async (req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      if (req.url === "/") {
        res.end(
          `<p>Checking your browser</p><script>setTimeout(() => location.href = "/article", 300)</script>`
        );
        return;
      }
      res.write("<!doctype html><html><head><title>Article</title>");
      await new Promise((resolve) => setTimeout(resolve, 500));
      res.end(
        `</head><body><div class="ad-slot" id="ad">ad</div><p id="story">story</p></body></html>`
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    // Without the SSRF proxy, which refuses this local server
    const plain = await chromium.launch().catch(() => null);
    if (!plain) {
      server.close();
      return ctx.skip();
    }

    try {
      const page = await plain.newPage();
      hideAds(page, blocker);
      await page.goto(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
      );
      await page.waitForURL(/\/article$/);
      await page.waitForLoadState("load");
      await page.waitForTimeout(1500);

      expect(await page.locator("#story").isVisible()).toBe(true);
      expect(await page.locator("#ad").isVisible()).toBe(false);
    } finally {
      await plain.close();
      server.close();
    }
  });

  it("looks at each frame once, however often it navigates", async (ctx) => {
    if (!browser) return ctx.skip();
    const passes = new Map<Frame, number>();
    const onFrameNavigated = blocker.onFrameNavigated;
    blocker.onFrameNavigated = async (frame: Frame) => {
      passes.set(frame, (passes.get(frame) ?? 0) + 1);
      return onFrameNavigated(frame);
    };

    try {
      const { context, page } = await open(`
        <p>story</p>
        <script>
          for (let i = 0; i < 5; i++) {
            const frame = document.createElement("iframe");
            document.body.append(frame);
            let n = 0;
            const timer = setInterval(() => {
              frame.src = "https://ads.example/rotating?" + n++;
              if (n === 15) clearInterval(timer);
            }, 100);
          }
        </script>
      `);
      await page.waitForTimeout(1000);

      const frames = [...passes.keys()].filter(
        (frame) => frame !== page.mainFrame()
      );
      expect(frames).toHaveLength(5);
      for (const frame of frames) expect(passes.get(frame)).toBe(1);
      await context.close();
    } finally {
      blocker.onFrameNavigated = onFrameNavigated;
    }
  });

  // History changes and links to a part of the page (single-page apps, docs
  // sites updating the address as they're scrolled) aren't new pages
  it("looks at a page once however often its address changes", async (ctx) => {
    if (!browser) return ctx.skip();
    const passes: string[] = [];
    const onFrameNavigated = blocker.onFrameNavigated;
    blocker.onFrameNavigated = async (frame: Frame) => {
      if (!frame.parentFrame()) passes.push(frame.url());
      return onFrameNavigated(frame);
    };

    try {
      const { context, page } = await open(`
        <p>story</p>
        <script>
          let n = 0;
          const timer = setInterval(() => {
            n++;
            if (n % 3 === 0) history.pushState({}, "", "/section-" + n);
            else if (n % 3 === 1) history.replaceState({}, "", "/?part=" + n);
            else location.hash = "part-" + n;
            if (n === 20) clearInterval(timer);
          }, 50);
        </script>
      `);
      await page.waitForTimeout(500);

      expect(passes).toEqual([ARCHIVED_URL]);
      expect(
        await page.evaluate(() => document.querySelectorAll("style").length)
      ).toBeLessThanOrEqual(2);
      await context.close();
    } finally {
      blocker.onFrameNavigated = onFrameNavigated;
    }
  });

  it("takes the elements that load ads out of the page", async (ctx) => {
    if (!browser) return ctx.skip();

    const { context, page } = await open(`
      <img id="ad-img" src="https://ads.example/a.png">
      <script id="ad-script" src="https://ads.example/a.js"></script>
      <link id="ad-style" rel="stylesheet" href="https://ads.example/a.css">
      <img id="photo" src="https://images.test/photo.png">
      <link id="canonical" rel="canonical" href="https://ads.example/">
    `);

    const removed = await removeAdElements(page, blocker);
    const left = await page.evaluate(() =>
      Array.from(document.querySelectorAll("[id]")).map((el) => el.id)
    );

    expect(removed).toBe(3);
    expect(left).toEqual(expect.arrayContaining(["photo", "canonical"]));
    expect(left).not.toEqual(
      expect.arrayContaining(["ad-img", "ad-script", "ad-style"])
    );
    await context.close();
  });

  it("leaves an ad company's own site with its own styles and images", async (ctx) => {
    if (!browser) return ctx.skip();

    const { context, page } = await open(
      `
      <link id="style" rel="stylesheet" href="https://listed.example/site.css">
      <img id="logo" src="https://listed.example/logo.png">
      <script id="script" src="https://listed.example/app.js"></script>
    `,
      "https://listed.example/"
    );

    expect(await removeAdElements(page, blocker)).toBe(0);
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll("[id]")).map((el) => el.id)
      )
    ).toEqual(["style", "logo", "script"]);
    await context.close();
  });

  it("still takes ads out of a page with a link inside an SVG", async (ctx) => {
    if (!browser) return ctx.skip();

    const { context, page } = await open(`
      <svg><link href="https://ads.example/icon.css"></link></svg>
      <img id="ad-img" src="https://ads.example/a.png">
    `);

    expect(await removeAdElements(page, blocker)).toBe(1);
    expect(await page.locator("#ad-img").count()).toBe(0);
    await context.close();
  });

  it("takes out an ad image that's preloaded", async (ctx) => {
    if (!browser) return ctx.skip();

    const { context, page } = await open(`
      <link id="preload" rel="preload" as="image" href="https://imgads.example/a.png">
      <link id="font" rel="preload" as="font" href="https://imgads.example/a.woff2" crossorigin>
    `);

    expect(await removeAdElements(page, blocker)).toBe(1);
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll("[id]")).map((el) => el.id)
      )
    ).toEqual(["font"]);
    await context.close();
  });
});
