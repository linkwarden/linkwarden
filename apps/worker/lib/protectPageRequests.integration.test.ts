import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import dgram from "node:dgram";
import http from "node:http";
import net, { AddressInfo } from "node:net";
import { Browser, chromium } from "playwright";
import { getDefaultContextOptions, launchBrowser } from "./browser";
import protectPageRequests from "./protectPageRequests";

// Runs a real Chromium (skipped where none is installed) the way the archiver
// does, against an "internal" server on loopback, and checks that nothing a
// page does reaches it. Internal addresses are blocked unless
// ALLOW_PRIVATE_NETWORK_ACCESS is set. Pages are opened with goto, as the
// archiver opens a link, from a route so they need no network themselves.

const SECRET = "internal-only-response";

let server: http.Server;
let port: number;
let ipv6 = true;
let connections = 0;
let upgrades: string[] = [];

// Stands in for the PROXY a self-hoster can set. It refuses everything, so a
// request that gets past the guard to it can't go further either.
let upstreamProxy: http.Server;
let upstreamProxyUrl: string;
let upstreamProxyHits: string[] = [];

const freePort = async () => {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
};

// A port that's free for UDP can be taken for TCP, so this tries until both work
const listenOnUdpAndTcp = async (onTraffic: () => void) => {
  for (let attempt = 1; ; attempt++) {
    const udp = dgram.createSocket("udp4");
    udp.on("message", onTraffic);
    await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", resolve));
    const { port } = udp.address();

    const tcp = net.createServer((socket) => {
      onTraffic();
      socket.destroy();
    });

    try {
      await new Promise<void>((resolve, reject) => {
        tcp.once("error", reject);
        tcp.listen(port, "127.0.0.1", resolve);
      });
    } catch (error) {
      udp.close();
      if (attempt === 10) throw error;
      continue;
    }

    return {
      port,
      close: async () => {
        udp.close();
        await new Promise<void>((resolve) => tcp.close(() => resolve()));
      },
    };
  }
};

const ARCHIVED_URL = "https://archived.example/";

// A dedicated, a module and a shared worker, each opening a WebSocket to `url`
const workerSockets = (url: string) => {
  const code = `new WebSocket(${JSON.stringify(url)})`;
  return `<script>
    const blob = URL.createObjectURL(new Blob([${JSON.stringify(
      code
    )}], { type: "text/javascript" }));
    new Worker(blob);
    new Worker(blob, { type: "module" });
    try { new SharedWorker(blob) } catch {}
  </script>`;
};

type Setup = {
  name: string;
  env: Record<string, string>;
  start: () => Promise<{ browser: Browser; stop: () => Promise<void> }>;
  // Whether Chrome itself goes through a proxy (the SSRF proxy, or PROXY), so
  // what page routing never sees can't get around it: WebSockets opened from
  // workers (routeWebSocket only swaps window.WebSocket, with an init script
  // that doesn't run in workers), speculation rules prefetches, WebRTC and
  // WebTransport (with WebRTC kept off UDP, which no proxy carries). A remote
  // browser, or one started some other way, only has page routing.
  proxied: boolean;
};

const setups: Setup[] = [
  {
    name: "the archiver's browser",
    env: {},
    start: async () => {
      const browser = await launchBrowser();
      return { browser, stop: () => browser.close() };
    },
    proxied: true,
  },
  {
    name: "the archiver's browser with PROXY set",
    env: { PROXY: "upstream" },
    start: async () => {
      const browser = await launchBrowser();
      return { browser, stop: () => browser.close() };
    },
    proxied: true,
  },
  {
    name: "a remote browser (PLAYWRIGHT_WS_URL)",
    env: { PLAYWRIGHT_WS_URL: "remote" },
    start: async () => {
      const debuggingPort = await freePort();
      const host = await chromium.launch({
        args: [`--remote-debugging-port=${debuggingPort}`],
      });
      vi.stubEnv("PLAYWRIGHT_WS_URL", `http://127.0.0.1:${debuggingPort}`);
      const browser = await launchBrowser();
      return {
        browser,
        stop: async () => {
          await browser.close();
          await host.close();
        },
      };
    },
    proxied: false,
  },
  {
    name: "a browser started some other way",
    env: {},
    start: async () => {
      const browser = await chromium.launch();
      return { browser, stop: () => browser.close() };
    },
    proxied: false,
  },
];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<p>${SECRET}</p>`);
  });
  server.on("connection", () => connections++);
  server.on("upgrade", (req, socket) => {
    upgrades.push(req.url ?? "");
    socket.destroy();
  });

  // Both IPv4 and IPv6 loopback where the machine has IPv6
  await new Promise<void>((resolve) => {
    server.once("error", () => {
      ipv6 = false;
      server.listen(0, "127.0.0.1", resolve);
    });
    server.listen(0, "::", resolve);
  });
  port = (server.address() as AddressInfo).port;

  upstreamProxy = http.createServer((req, res) => {
    upstreamProxyHits.push(req.url ?? "");
    res.writeHead(403).end();
  });
  upstreamProxy.on("connect", (req, socket) => {
    upstreamProxyHits.push(req.url ?? "");
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  await new Promise<void>((resolve) =>
    upstreamProxy.listen(0, "127.0.0.1", resolve)
  );
  upstreamProxyUrl = `http://127.0.0.1:${
    (upstreamProxy.address() as AddressInfo).port
  }`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => upstreamProxy.close(() => resolve()));
});

describe.each(setups)("protectPageRequests, $name", (setup) => {
  let browser: Browser | null = null;
  let stop = async () => {};

  beforeAll(async () => {
    vi.stubEnv("ALLOW_PRIVATE_NETWORK_ACCESS", undefined);
    vi.stubEnv("PROXY", undefined);
    vi.stubEnv("PLAYWRIGHT_WS_URL", undefined);
    if (setup.env.PROXY) vi.stubEnv("PROXY", upstreamProxyUrl);

    const started = await setup.start().catch(() => null);
    if (started) {
      browser = started.browser;
      stop = started.stop;
    }
  });

  afterAll(async () => {
    await stop();
    vi.unstubAllEnvs();
  });

  const newPage = async () => {
    const context = await browser!.newContext(getDefaultContextOptions());
    await protectPageRequests(context);
    return { context, page: await context.newPage() };
  };

  // Opens `html` the way the archiver opens a link, and gives what it starts
  // time to connect or be refused
  const openArchived = async (html: string) => {
    const { context, page } = await newPage();
    await context.route(ARCHIVED_URL, (route) =>
      route.fulfill({ contentType: "text/html", body: html })
    );
    await page.goto(ARCHIVED_URL);
    await page.waitForTimeout(2000);
    const done = await page.evaluate(
      () => ((window as any).__done ?? []) as string[]
    );
    await context.close();
    return done;
  };

  it("doesn't open an internal address", async (ctx) => {
    if (!browser) return ctx.skip();
    connections = 0;
    upstreamProxyHits = [];

    const urls = [
      `http://127.0.0.1:${port}/`,
      `http://localhost:${port}/`,
      `https://localhost:${port}/`,
      `http://2130706433:${port}/`,
      ...(ipv6 ? [`http://[::1]:${port}/`] : []),
    ];

    const { context, page } = await newPage();
    for (const url of urls) {
      const response = await page
        .goto(url, { timeout: 10_000 })
        .catch(() => null);
      const body = (await response?.text().catch(() => "")) ?? "";
      expect(body, url).not.toContain(SECRET);
    }
    await context.close();

    expect(connections).toBe(0);
    expect(upstreamProxyHits).toEqual([]);
  });

  it("doesn't load or send anything from a page to an internal address", async (ctx) => {
    if (!browser) return ctx.skip();
    connections = 0;
    upstreamProxyHits = [];

    const done = await openArchived(`
      <img src="http://127.0.0.1:${port}/img.png">
      <iframe src="http://localhost:${port}/frame"></iframe>
      <script src="http://127.0.0.1:${port}/script.js"></script>
      <link rel="stylesheet" href="https://localhost:${port}/style.css">
      <link rel="prefetch" href="http://127.0.0.1:${port}/prefetch">
      <a id="link" href="#" ping="http://127.0.0.1:${port}/ping">link</a>
      <script>
        window.__done = [];
        fetch("http://127.0.0.1:${port}/fetch").then(
          (res) => window.__done.push("fetch " + res.status),
          () => window.__done.push("fetch failed")
        );
        fetch("http://127.0.0.1:${port}/keepalive", { method: "POST", body: "x", keepalive: true }).catch(() => {});
        navigator.sendBeacon("http://127.0.0.1:${port}/beacon", "x");
        document.getElementById("link").click();
      </script>
    `);

    expect(done).toContain("fetch failed");
    expect(connections).toBe(0);
    expect(upstreamProxyHits).toEqual([]);
  });

  it("blocks a page's WebSocket to an internal address", async (ctx) => {
    if (!browser) return ctx.skip();
    upgrades = [];
    connections = 0;

    const done = await openArchived(`<script>
      window.__done = [];
      const ws = new WebSocket("ws://127.0.0.1:${port}/page");
      ws.onopen = () => window.__done.push("open");
    </script>`);

    expect(done).not.toContain("open");
    expect(upgrades).toEqual([]);
    expect(connections).toBe(0);
  });

  // With PROXY set they go to that proxy, which, when it's outside the
  // network, can't reach anything internal
  (setup.proxied ? it : it.fails)(
    "keeps WebSockets opened from workers away from internal addresses",
    async (ctx) => {
      if (!browser) return ctx.skip();
      upgrades = [];
      connections = 0;

      await openArchived(workerSockets(`ws://127.0.0.1:${port}/worker`));

      expect(upgrades).toEqual([]);
      expect(connections).toBe(0);
    }
  );

  (setup.proxied ? it : it.fails)(
    "doesn't prefetch speculation rules from an internal address",
    async (ctx) => {
      if (!browser) return ctx.skip();
      connections = 0;

      await openArchived(`<script type="speculationrules">
        {"prefetch": [{"source": "list", "urls": ["http://127.0.0.1:${port}/speculation"]}]}
      </script>`);

      expect(connections).toBe(0);
    }
  );

  (setup.proxied ? it : it.fails)(
    "doesn't send WebRTC or WebTransport traffic to an internal address",
    async (ctx) => {
      if (!browser) return ctx.skip();
      let packets = 0;
      // TURN also runs over TCP
      const target = await listenOnUdpAndTcp(() => packets++);

      try {
        await openArchived(`<script>
          for (const urls of ["stun:127.0.0.1:${target.port}", "turn:127.0.0.1:${target.port}?transport=udp", "turn:127.0.0.1:${target.port}?transport=tcp"]) {
            const peer = new RTCPeerConnection({ iceServers: [{ urls, username: "u", credential: "p" }] });
            peer.createDataChannel("x");
            peer.createOffer().then((offer) => peer.setLocalDescription(offer));
          }
          try { new WebTransport("https://127.0.0.1:${target.port}/").ready.catch(() => {}) } catch {}
        </script>`);
      } finally {
        await target.close();
      }

      expect(packets).toBe(0);
    }
  );
});

describe("protectPageRequests with ALLOW_PRIVATE_NETWORK_ACCESS", () => {
  let browser: Browser | null = null;

  beforeAll(async () => {
    vi.stubEnv("ALLOW_PRIVATE_NETWORK_ACCESS", "true");
    vi.stubEnv("PROXY", undefined);
    vi.stubEnv("PLAYWRIGHT_WS_URL", undefined);
    browser = await launchBrowser().catch(() => null);
  });

  afterAll(async () => {
    await browser?.close();
    vi.unstubAllEnvs();
  });

  // Shows the internal server is reachable, so the blocks above are the
  // guard's doing
  it("opens an internal address", async (ctx) => {
    if (!browser) return ctx.skip();
    connections = 0;

    const context = await browser.newContext(getDefaultContextOptions());
    await protectPageRequests(context);
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    const content = await page.content();
    await context.close();

    expect(content).toContain(SECRET);
    expect(connections).toBeGreaterThan(0);
  });
});
