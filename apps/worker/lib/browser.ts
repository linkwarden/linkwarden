import {
  chromium,
  devices,
  type Browser,
  type LaunchOptions,
  type BrowserContextOptions,
} from "playwright";
import { getSsrfProxyUrl } from "./ssrfProxy";

export function getBrowserOptions(): LaunchOptions {
  let browserOptions: LaunchOptions = {
    // headless: false,
  };

  if (process.env.PROXY) {
    browserOptions.proxy = {
      server: process.env.PROXY,
      bypass: process.env.PROXY_BYPASS,
      username: process.env.PROXY_USERNAME,
      password: process.env.PROXY_PASSWORD,
    };
  }

  if (
    process.env.PLAYWRIGHT_LAUNCH_OPTIONS_EXECUTABLE_PATH &&
    !process.env.PLAYWRIGHT_WS_URL
  ) {
    browserOptions.executablePath =
      process.env.PLAYWRIGHT_LAUNCH_OPTIONS_EXECUTABLE_PATH;
  }

  return browserOptions;
}

export function getDefaultContextOptions(): BrowserContextOptions {
  const base: BrowserContextOptions = {
    ...devices["Desktop Chrome"],
    ignoreHTTPSErrors:
      process.env.ALLOW_INSECURE_TLS === "true" ||
      process.env.IGNORE_HTTPS_ERRORS === "true",
  };

  if (process.env.PLAYWRIGHT_WS_URL) {
    const launchLike = getBrowserOptions();
    return {
      ...base,
      ...(launchLike as unknown as Partial<BrowserContextOptions>),
    };
  }

  return base;
}

const browsersBehindSsrfProxy = new WeakSet<Browser>();

// Whether every request this browser makes goes through the SSRF proxy, so its
// pages need no other guard
export function isBehindSsrfProxy(browser: Browser | null) {
  return Boolean(browser && browsersBehindSsrfProxy.has(browser));
}

export async function launchBrowser(): Promise<Browser> {
  const browserOptions = getBrowserOptions();

  if (process.env.PLAYWRIGHT_WS_URL) {
    return chromium.connectOverCDP(process.env.PLAYWRIGHT_WS_URL);
  }

  // Chrome fetches pages itself, through the SSRF proxy, so sites see a normal
  // browser. A remote browser can't reach the proxy, and with PROXY set the
  // requests have to leave through that one, so protectPageRequests guards
  // those instead.
  const useSsrfProxy =
    !process.env.PROXY && process.env.ALLOW_PRIVATE_NETWORK_ACCESS !== "true";

  if (useSsrfProxy) {
    browserOptions.proxy = {
      server: await getSsrfProxyUrl(),
      // Chrome sends localhost straight to the network unless told otherwise
      bypass: "<-loopback>",
    };
  }

  // WebRTC sends UDP (STUN/TURN) to any address a page gives it, around every
  // proxy. This keeps it to TURN over TCP, which goes through the proxy.
  if (process.env.ALLOW_PRIVATE_NETWORK_ACCESS !== "true") {
    browserOptions.args = [
      ...(browserOptions.args ?? []),
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ];
  }

  const browser = await chromium.launch(browserOptions);
  if (useSsrfProxy) browsersBehindSsrfProxy.add(browser);

  return browser;
}
