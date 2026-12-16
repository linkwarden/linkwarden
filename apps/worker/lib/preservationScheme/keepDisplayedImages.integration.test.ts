import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser, chromium, Page } from "playwright";
import keepDisplayedImages from "./keepDisplayedImages";

// Runs a real Chromium (skipped where none is installed). Pages and images
// come from a route, not the network: an image's width is the number at the
// end of its name, so pic-400.svg is 400 by 200.

let browser: Browser | null = null;

beforeAll(async () => {
  browser = await chromium.launch().catch(() => null);
});

afterAll(async () => {
  await browser?.close();
});

const svg = (width: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${
    width / 2
  }"><rect width="100%" height="100%" fill="teal"/></svg>`;

const open = async (html: string, deviceScaleFactor: number) => {
  const context = await browser!.newContext({
    viewport: { width: 1000, height: 800 },
    deviceScaleFactor,
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const width = Number(url.pathname.match(/-(\d+)\.svg$/)?.[1]);

    if (url.pathname.endsWith("/page")) {
      return route.fulfill({ contentType: "text/html", body: html });
    }
    if (width) {
      return route.fulfill({ contentType: "image/svg+xml", body: svg(width) });
    }
    return route.fulfill({ status: 404 });
  });

  const page = await context.newPage();
  await page.goto("https://images.test/dir/page");
  await page.waitForLoadState("load");
  return { context, page };
};

// Which image each <img> shows, and at what size
const shown = (page: Page) =>
  page.evaluate(() =>
    Object.fromEntries(
      Array.from(document.images).map((img) => {
        const box = img.getBoundingClientRect();
        return [
          img.id,
          {
            currentSrc: img.currentSrc,
            width: box.width,
            height: box.height,
            loaded: img.complete && img.naturalWidth > 0,
          },
        ];
      })
    )
  );

// Every image URL in the html, the way a fetcher like monolith reads it
const imageUrls = (page: Page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll("img, source")).flatMap((el) => [
      ...(el.getAttribute("src") ? [el.getAttribute("src")!] : []),
      ...(el.getAttribute("srcset") ?? "")
        .split(/,\s+/)
        .map((candidate) => candidate.trim().split(/\s+/)[0])
        .filter(Boolean),
    ])
  );

const page = `
  <img id="widths" src="/fallback-100.svg"
    srcset="/pic-400.svg 400w, /pic-800.svg 800w, /pic-1600.svg 1600w" sizes="400px">
  <img id="densities" src="/logo-50.svg"
    srcset="/logo-50.svg 1x, /logo-100.svg 2x">
  <picture>
    <source media="(min-width: 600px)"
      srcset="/wide-1200.svg 1200w, /wide-2400.svg 2400w" sizes="600px">
    <source srcset="/narrow-300.svg">
    <img id="picture" src="/picture-fallback-200.svg">
  </picture>
  <img id="commas" sizes="300px"
    srcset="/c_fill,w_300/crop-300.svg 300w, /c_fill,w_600/crop-600.svg 600w">
  <img id="relative" srcset="photo-250.svg 1x, photo-500.svg 2x">
  <img id="plain" src="/plain-120.svg">
`;

describe.each([1, 2])("keepDisplayedImages at %ix", (deviceScaleFactor) => {
  it("leaves each image with only the one the browser showed", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page: tab } = await open(page, deviceScaleFactor);
    const before = await shown(tab);

    await tab.evaluate(keepDisplayedImages);
    const urls = await imageUrls(tab);
    const html = await tab.content();
    await context.close();

    // Each image now offers just the one it showed
    const showing = Object.values(before)
      .filter((image) => image.loaded)
      .map((image) => image.currentSrc);
    expect(showing).toHaveLength(6);
    expect(
      new Set(urls.map((url) => new URL(url, "https://images.test/dir/").href))
    ).toEqual(new Set(showing));
    expect(html).not.toContain("<source");

    // The saved html shows the same images at the same sizes
    const { context: again, page: reopened } = await open(
      html,
      deviceScaleFactor
    );
    expect(await shown(reopened)).toEqual(before);
    await again.close();
  });
});

describe("keepDisplayedImages", () => {
  it("keeps commas inside image URLs", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page: tab } = await open(page, 1);

    await tab.evaluate(keepDisplayedImages);
    const srcset = await tab.getAttribute("#commas", "srcset");
    await context.close();

    expect(srcset).toBe("https://images.test/c_fill,w_300/crop-300.svg 300w");
  });

  it("keeps src when the browser showed it rather than a srcset image", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page: tab } = await open(
      `<img id="src" src="/plain-300.svg" srcset="/plain-600.svg 2x">`,
      1
    );

    await tab.evaluate(keepDisplayedImages);
    const attributes = await tab.$eval("#src", (img) => img.outerHTML);
    await context.close();

    expect(attributes).toBe('<img id="src" src="/plain-300.svg">');
  });

  it("keeps only the smallest version of images the browser hasn't shown", async (ctx) => {
    if (!browser) return ctx.skip();
    const html = `
      <div style="height: 20000px"></div>
      <img id="lazy" loading="lazy" src="/lazy-1600.svg" sizes="400px"
        srcset="/lazy-800.svg 800w, /lazy-400.svg 400w, /lazy-1600.svg 1600w">
      <img id="logo" loading="lazy" srcset="/logo-50.svg, /logo-100.svg 2x">
      <img id="plain" loading="lazy" src="/plain-300.svg">
      <div style="display: none">
        <picture>
          <source media="(min-width: 600px)"
            srcset="/hidden-1200.svg 1200w, /hidden-600.svg 600w">
          <img id="hidden" loading="lazy" src="/hidden-fallback-300.svg">
        </picture>
      </div>`;
    const { context, page: tab } = await open(html, 1);

    await tab.evaluate(keepDisplayedImages);
    const after = await tab.evaluate(() =>
      Array.from(document.querySelectorAll("img, source")).map((el) =>
        el.outerHTML.replace(/\s+/g, " ")
      )
    );
    const saved = await tab.content();
    await context.close();

    expect(after).toEqual([
      '<img id="lazy" loading="lazy" sizes="400px" srcset="/lazy-400.svg 400w">',
      '<img id="logo" loading="lazy" srcset="/logo-50.svg">',
      '<img id="plain" loading="lazy" src="/plain-300.svg">',
      '<source media="(min-width: 600px)" srcset="/hidden-600.svg 600w">',
      '<img id="hidden" loading="lazy" src="/hidden-fallback-300.svg">',
    ]);

    // Scrolled to in the saved page, they show at the size they would have
    const { context: again, page: reopened } = await open(saved, 1);
    await reopened.locator("#lazy").scrollIntoViewIfNeeded();
    await reopened.waitForFunction(() =>
      ["lazy", "logo"].every(
        (id) => (document.getElementById(id) as HTMLImageElement).complete
      )
    );
    const sizes = await reopened.evaluate(() =>
      ["lazy", "logo"].map((id) => {
        const box = document.getElementById(id)!.getBoundingClientRect();
        return [box.width, box.height];
      })
    );
    await again.close();

    expect(sizes).toEqual([
      [400, 200],
      [50, 25],
    ]);
  });

  it("leaves an image showing a blob: URL as it is", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page: tab } = await open(
      `<img id="blob" src="/blob-fallback-100.svg">`,
      1
    );
    await tab.evaluate(async () => {
      const img = document.getElementById("blob") as HTMLImageElement;
      const blob = await (await fetch("/blob-80.svg")).blob();
      img.srcset = `${URL.createObjectURL(blob)} 1x`;
      await new Promise((resolve) => (img.onload = resolve));
    });
    const before = await tab.$eval("#blob", (img) => img.outerHTML);

    await tab.evaluate(keepDisplayedImages);
    const after = await tab.$eval("#blob", (img) => img.outerHTML);
    await context.close();

    expect(after).toBe(before);
  });
});
