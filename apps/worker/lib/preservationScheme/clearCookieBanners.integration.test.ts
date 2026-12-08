import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import http from "node:http";
import { AddressInfo } from "node:net";
import { Browser, chromium, Frame, Page } from "playwright";
import { launchBrowser } from "../browser";
import clearCookieBanners from "./clearCookieBanners";

// Runs a real Chromium (skipped where none is installed). Pages come from a
// route, not the network. Each banner's buttons record the choice in
// window.choice and remove the banner, the way a consent tool does.

let browser: Browser | null = null;

beforeAll(async () => {
  browser = await chromium.launch().catch(() => null);
});

afterAll(async () => {
  await browser?.close();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const choose = `<script>
  function choose(choice, banner) {
    window.choice = choice;
    document.querySelector(banner).remove();
  }
</script>`;

const open = async (
  url: string,
  pages: Record<string, string>,
  on: Browser = browser!
) => {
  const context = await on.newContext();
  await context.route("**/*", (route) => {
    const body = pages[route.request().url()];
    return body === undefined
      ? route.fulfill({ status: 404 })
      : route.fulfill({ contentType: "text/html", body });
  });

  const page = await context.newPage();
  await page.goto(url);
  await page.waitForLoadState("load");
  return { context, page };
};

const choice = (page: Page | Frame) =>
  page.evaluate(() => (window as any).choice);

// A banner no rule knows, with these buttons
const unknownBanner = (buttons: string[]) => `
  <div id="notice" style="position: fixed; bottom: 0; left: 0; right: 0;
    padding: 24px; background: white; border-top: 1px solid #ccc">
    <p>We use cookies to improve your experience and to show you
    personalised ads. You can choose which cookies we use.</p>
    ${buttons
      .map(
        (button) =>
          `<button onclick="choose('${button}', '#notice')">${button}</button>`
      )
      .join("")}
  </div>
  ${choose}`;

describe("clearCookieBanners", () => {
  it("accepts a banner whose rule knows how", async (ctx) => {
    if (!browser) return ctx.skip();
    // autoconsent's "123inkt" rule
    const { context, page } = await open("https://shop.test/", {
      "https://shop.test/": `
        <p>Products</p>
        <div class="c-simple-popup"><div class="c-cookie-popup">
          <p>Cookies</p>
          <button data-role="refuse-cookies"
            onclick="choose('refused', '.c-simple-popup')">Refuse</button>
          <button data-role="accept-cookies"
            onclick="choose('accepted', '.c-simple-popup')">Accept</button>
        </div></div>
        ${choose}`,
    });

    expect(await clearCookieBanners(page)).toBe(true);
    expect(await choice(page)).toBe("accepted");
    expect(await page.locator(".c-cookie-popup").count()).toBe(0);
    await context.close();
  });

  it("rejects a banner whose rule can only reject", async (ctx) => {
    if (!browser) return ctx.skip();
    // autoconsent's "auto_CA_cmpa-acpm.ca_nja" rule, which has no way to accept
    const { context, page } = await open("https://www.cmpa-acpm.ca/", {
      "https://www.cmpa-acpm.ca/": `<body>
        <div id="cc--main"><div id="cc_div"><div id="cm"><div id="c-inr">
          <p>This site uses cookies</p>
          <div id="c-bns">
            <button id="c-p-bn"
              onclick="choose('accepted', '#cc--main')">Accept all</button>
            <button id="c-s-bn"
              onclick="choose('refused', '#cc--main')">Necessary only</button>
          </div>
        </div></div></div></div>
        ${choose}</body>`,
    });

    expect(await clearCookieBanners(page)).toBe(true);
    expect(await choice(page)).toBe("refused");
    await context.close();
  });

  it("rejects a banner when accepting doesn't work", async (ctx) => {
    if (!browser) return ctx.skip();
    // autoconsent's "Drupal" rule, whose accept button this banner lacks
    const { context, page } = await open("https://drupal.test/", {
      "https://drupal.test/": `
        <div id="drupalorg-crosssite-gdpr">
          <p>Cookies</p>
          <button class="no"
            onclick="choose('refused', '#drupalorg-crosssite-gdpr')">No</button>
        </div>
        ${choose}`,
    });

    expect(await clearCookieBanners(page)).toBe(true);
    expect(await choice(page)).toBe("refused");
    await context.close();
  });

  it.for([
    { buttons: ["Accept all"], picks: "Accept all" },
    { buttons: ["Accept all", "Reject all"], picks: "Reject all" },
  ])(
    "on a banner no rule knows, with $buttons, clicks $picks",
    async ({ buttons, picks }, ctx) => {
      if (!browser) return ctx.skip();
      const { context, page } = await open("https://blog.test/", {
        "https://blog.test/": `<p>A post</p>${unknownBanner(buttons)}`,
      });

      expect(await clearCookieBanners(page)).toBe(true);
      expect(await choice(page)).toBe(picks);
      await context.close();
    }
  );

  it("accepts a banner shown in a frame", async (ctx) => {
    if (!browser) return ctx.skip();
    // autoconsent's "piano.io" rule, which runs in frames
    const { context, page } = await open("https://news.test/", {
      "https://news.test/": `<p>News</p>
        <iframe src="https://consent.test/banner" width="600" height="300"></iframe>`,
      "https://consent.test/banner": `
        <div id="piano-cookie_banner">
          <p>Cookies</p>
          <button data-close-button
            onclick="choose('closed', '#piano-cookie_banner')">Close</button>
          <button data-acceptance-button
            onclick="choose('accepted', '#piano-cookie_banner')">Accept</button>
        </div>
        ${choose}`,
    });

    expect(await clearCookieBanners(page)).toBe(true);
    const frame = page.frames().find((f) => f.url().includes("consent.test"));
    expect(await choice(frame!)).toBe("accepted");
    await context.close();
  });

  it("finishes quickly on a page without a banner", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page } = await open("https://plain.test/", {
      "https://plain.test/": `<article><h1>Plain</h1><p>Just text.</p></article>`,
    });

    const started = Date.now();
    expect(await clearCookieBanners(page)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_500);
    await context.close();
  });

  it("leaves banners alone when DISABLE_COOKIE_BANNER_REMOVAL is true", async (ctx) => {
    if (!browser) return ctx.skip();
    vi.stubEnv("DISABLE_COOKIE_BANNER_REMOVAL", "true");
    const { context, page } = await open("https://blog.test/", {
      "https://blog.test/": `<p>A post</p>${unknownBanner(["Accept all"])}`,
    });

    expect(await clearCookieBanners(page)).toBe(false);
    expect(await choice(page)).toBeUndefined();
    expect(await page.locator("#notice").count()).toBe(1);
    expect(
      await page.evaluate(() => typeof (window as any).autoconsentSendMessage)
    ).toBe("undefined");
    await context.close();
  });

  it("gives its script to at most 30 frames", async (ctx) => {
    if (!browser) return ctx.skip();
    const pages: Record<string, string> = {
      "https://ads.test/": Array.from(
        { length: 40 },
        (_, i) =>
          `<iframe src="https://ad${i}.test/" width="10" height="10"></iframe>`
      ).join(""),
    };
    for (let i = 0; i < 40; i++) pages[`https://ad${i}.test/`] = `Ad ${i}`;
    const { context, page } = await open("https://ads.test/", pages);

    await clearCookieBanners(page);
    const given = await Promise.all(
      page
        .frames()
        .filter((frame) => frame.parentFrame())
        .map((frame) =>
          frame.evaluate(
            () =>
              typeof (window as any).autoconsentReceiveMessage === "function"
          )
        )
    );
    await context.close();

    expect(given).toHaveLength(40);
    expect(given.filter(Boolean)).toHaveLength(30);
  });

  // Messages are only collected from frames given the script
  it("ignores messages waiting in a frame it didn't give its script", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page } = await open("https://blog.test/", {
      "https://blog.test/": `<p>A post</p>
        <iframe srcdoc="<p>Not a web address</p><script>
          window.__linkwardenAutoconsentOutbox = () => JSON.stringify([
            { type: 'init', url: location.href },
            { type: 'popupFound', cmp: 'x', url: location.href },
          ]);
          window.autoconsentReceiveMessage = (message) => {
            window.received = message;
          };
        </script>"></iframe>
        ${unknownBanner(["Accept all"])}`,
    });
    const frame = page.frames().find((f) => f.url() === "about:srcdoc")!;

    expect(await clearCookieBanners(page)).toBe(true);
    expect(await choice(page)).toBe("Accept all");
    expect(await frame.evaluate(() => (window as any).received)).toBe(
      undefined
    );
    await context.close();
  });

  // A hostile page, doing what it can to make the worker hold on to memory,
  // for as long as it stays open
  it.for([
    {
      name: "sends messages as fast as it can",
      script: `const flood = () => {
          for (let i = 0; i < 2000; i++) window.autoconsentSendMessage({});
          setTimeout(flood, 0);
        };
        flood();`,
    },
    {
      name: "answers every message with something huge",
      script: `const huge = "x".repeat(20_000_000);
        window.autoconsentReceiveMessage = () => huge;
        window.__linkwardenAutoconsentOutbox = () =>
          JSON.stringify(Array.from({ length: 50 }, () => ({ type: "init" })));`,
    },
    {
      name: "hands over something huge when its messages are collected",
      script: `const huge = "x".repeat(20_000_000);
        window.__linkwardenAutoconsentOutbox = () => huge;`,
    },
  ])(
    "keeps the worker's memory in check when a page $name",
    { timeout: 60_000 },
    async ({ script }, ctx) => {
      if (!browser) return ctx.skip();
      const { context, page } = await open("https://hostile.test/", {
        "https://hostile.test/": `<p>An article</p>${unknownBanner([
          "Accept all",
        ])}<script>
          const wait = setInterval(() => {
            if (!window.autoconsentSendMessage) return;
            clearInterval(wait);
            ${script}
          }, 5);
        </script>`,
      });

      const heapBefore = process.memoryUsage().heapUsed;
      let peak = heapBefore;
      const sampler = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().heapUsed);
      }, 50);

      try {
        await clearCookieBanners(page);
        // About as long as the rest of an archive takes
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      } finally {
        clearInterval(sampler);
      }

      const closing = await Promise.race([
        context.close().then(() => "closed"),
        new Promise((resolve) => setTimeout(() => resolve("stuck"), 10_000)),
      ]);

      expect(Math.round((peak - heapBefore) / 1e6)).toBeLessThan(150);
      expect(closing).toBe("closed");
    }
  );

  // Playwright reports an address change by script as a navigation
  it("finishes quickly on a page that keeps changing its address", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page } = await open("https://app.test/", {
      "https://app.test/": `<p>App</p><script>
        setInterval(() => history.replaceState(null, "", "?t=" + Date.now()), 150);
      </script>`,
    });
    // What autoconsent logs when its script runs twice in one page
    const reruns: string[] = [];
    page.on("console", (message) => {
      if (message.text().includes("already initialized")) {
        reruns.push(message.text());
      }
    });

    const started = Date.now();
    expect(await clearCookieBanners(page)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(reruns).toEqual([]);
    await context.close();
  });

  it("clears a banner on a page that changes its address while it's being cleared", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page } = await open("https://app.test/", {
      "https://app.test/": `<p>App</p>${unknownBanner(["Accept all"])}<script>
        setInterval(() => history.replaceState(null, "", "?t=" + Date.now()), 50);
      </script>`,
    });

    expect(await clearCookieBanners(page)).toBe(true);
    expect(await choice(page)).toBe("Accept all");
    await context.close();
  });

  // Consent tools can be set to reload the page once a choice is made, which
  // takes autoconsent's last messages with it
  it("finishes quickly when answering the banner reloads the page", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page } = await open("https://news.test/", {
      "https://news.test/": `<p>News</p>
        <div id="notice" style="position: fixed; bottom: 0; left: 0;
          right: 0; padding: 24px; background: white">
          <p>We use cookies to improve your experience and to show you
          personalised ads. You can choose which cookies we use.</p>
          <button onclick="document.cookie = 'consent=1; path=/';
            location.reload()">Accept all</button>
        </div>
        <script>
          if (document.cookie.includes("consent=1")) {
            document.getElementById("notice").remove();
          }
        </script>`,
    });
    const navigations: string[] = [];
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) navigations.push(frame.url());
    });

    const started = Date.now();
    expect(await clearCookieBanners(page)).toBe(true);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(navigations).toEqual(["https://news.test/"]);
    expect(await page.locator("#notice").count()).toBe(0);
    await context.close();
  });

  it("returns when the page closes while banners are being cleared", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page } = await open("https://blog.test/", {
      "https://blog.test/": `<p>A post</p>${unknownBanner(["Accept all"])}`,
    });

    const clearing = clearCookieBanners(page);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await page.close();

    expect(typeof (await clearing)).toBe("boolean");
    await context.close();
  });

  it("gives up in time on a page that already has autoconsent's function", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page } = await open("https://blog.test/", {
      "https://blog.test/": `<p>A post</p>${unknownBanner(["Accept all"])}
        <script>window.autoconsentReceiveMessage = () => {};</script>`,
    });

    const started = Date.now();
    expect(await clearCookieBanners(page)).toBe(false);
    expect(Date.now() - started).toBeLessThan(4_000);
    await context.close();
  });

  // The page shares autoconsent's world, so it can send anything
  it("shrugs off malformed messages from the page", async (ctx) => {
    if (!browser) return ctx.skip();
    const { context, page } = await open("https://blog.test/", {
      "https://blog.test/": `<p>A post</p>${unknownBanner(["Accept all"])}
        <script>
          const timer = setInterval(() => {
            const send = window.autoconsentSendMessage;
            if (!send) return;
            clearInterval(timer);
            for (const message of [null, "init", 5, [], { type: 5 },
              { type: "eval", code: 5 }, { type: "eval", id: "x", code: "throw 1" },
              { type: "popupFound", cmp: {} }, { type: "optInResult" },
              { type: "report" }, { type: "report", state: null }]) {
              send(message).catch(() => {});
            }
          }, 5);
        </script>`,
    });

    expect(await clearCookieBanners(page)).toBe(true);
    expect(await choice(page)).toBe("Accept all");
    await context.close();
  });

  it("clears banners in a remote browser (PLAYWRIGHT_WS_URL)", async (ctx) => {
    if (!browser) return ctx.skip();
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));

    const host = await chromium.launch({
      args: [`--remote-debugging-port=${port}`],
    });
    const remote = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    try {
      const { context, page } = await open(
        "https://blog.test/",
        {
          "https://blog.test/": `<p>A post</p>${unknownBanner(["Accept all"])}`,
        },
        remote
      );

      expect(await clearCookieBanners(page)).toBe(true);
      expect(await choice(page)).toBe("Accept all");
      await context.close();
    } finally {
      await remote.close();
      await host.close();
    }
  });

  // Clicking through a banner is like any other click on the page
  it("doesn't let a banner's button reach an internal address", async (ctx) => {
    if (!browser) return ctx.skip();
    let hits = 0;
    const internal = http.createServer((req, res) => {
      hits++;
      res.end("internal");
    });
    await new Promise<void>((resolve) =>
      internal.listen(0, "127.0.0.1", resolve)
    );
    const target = `http://127.0.0.1:${
      (internal.address() as AddressInfo).port
    }`;
    const archiver = await launchBrowser();

    try {
      const context = await archiver.newContext();
      await context.route("https://news.test/", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<p>News</p>
            <div id="notice" style="position: fixed; bottom: 0; left: 0;
              right: 0; padding: 24px; background: white">
              <p>We use cookies to improve your experience and to show you
              personalised ads. You can choose which cookies we use.</p>
              <button onclick="
                fetch('${target}/fetch', { mode: 'no-cors' }).catch(() => {});
                navigator.sendBeacon('${target}/beacon', 'x');
                new Image().src = '${target}/image';
                window.open('${target}/popup');
                location.href = '${target}/navigate';
              ">Accept all</button>
            </div>`,
        })
      );
      const page = await context.newPage();
      await page.goto("https://news.test/");
      await page.waitForLoadState("load");

      expect(await clearCookieBanners(page)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await context.close();

      expect(hits).toBe(0);
    } finally {
      await archiver.close();
      await new Promise((resolve) => internal.close(resolve));
    }
  });
});
