import type { Page } from "playwright";
import {
  PlaywrightBlocker,
  Request,
  adsLists,
} from "@ghostery/adblocker-playwright";

// Hides ads in archived pages with the filter lists ad blockers use. Nothing
// is blocked on the network: requests aren't intercepted, since some sites
// refuse any browser that does that. Ads are hidden as the page loads, and the
// elements that load them are taken out before each capture.

const LIST_TIMEOUT_MS = 60_000;
// How long to wait before trying to download the lists again after a failure
const RETRY_AFTER_MS = 10 * 60_000;
// The lists change often, so a long-running worker downloads them again daily
const REFRESH_AFTER_MS = 24 * 60 * 60_000;
// Frames a page can have looked at besides itself, since a page can keep
// adding them
const MAX_FRAMES = 100;

let blocker: PlaywrightBlocker | null = null;
let loadedAt = 0;
let failedAt = 0;
let loading: Promise<void> | undefined;

// The lists are read whatever the server returns, so an error page has to
// count as a failed download
async function fetchList(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${response.status} from ${url}`);
  return response;
}

function loadLists() {
  if (!loading) {
    // Stops the downloads still going once the lists can't all be had
    const downloads = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    loading = Promise.race([
      PlaywrightBlocker.fromLists(
        (url: string) => fetchList(url, downloads.signal),
        adsLists,
        {
          // Network rules aren't used to block anything, only to tell which
          // elements load ads
          loadNetworkFilters: true,
          loadCosmeticFilters: true,
        }
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("timed out")),
          LIST_TIMEOUT_MS
        );
      }),
    ])
      .then((loaded) => {
        blocker = loaded;
        loadedAt = Date.now();
      })
      .catch((err) => {
        downloads.abort();
        failedAt = Date.now();
        console.error(
          "Couldn't download the ad filter lists:",
          err instanceof Error ? err.message : err
        );
      })
      .finally(() => {
        clearTimeout(timer);
        loading = undefined;
      });
  }

  return loading;
}

// Downloads the lists the first time they're needed. Archiving goes on without
// them, with ads left in, while they can't be downloaded.
export async function getAdBlocker(): Promise<PlaywrightBlocker | null> {
  const now = Date.now();
  const canRetry = now - failedAt >= RETRY_AFTER_MS;

  if (blocker) {
    // Pages keep using the lists they have until the new ones are in
    if (now - loadedAt >= REFRESH_AFTER_MS && canRetry) void loadLists();
    return blocker;
  }

  if (canRetry) await loadLists();
  return blocker;
}

type Frame = Parameters<PlaywrightBlocker["onFrameNavigated"]>[0];

// An ad company's own site is on the lists itself. It's left as it is, so it
// keeps its own styles, images and scripts.
function isListedSite(blocker: PlaywrightBlocker, url: string) {
  try {
    return blocker.match(
      Request.fromRawDetails({ url, sourceUrl: url, type: "main_frame" })
    ).match;
  } catch {
    return false;
  }
}

// Hides the elements the lists name, in the page and its frames as they load.
// Returns a function that stops it.
export function hideAds(page: Page, blocker: PlaywrightBlocker) {
  const framesSeen = new WeakSet<Frame>();
  let frames = 0;

  const lookAt = (frame: Frame) => {
    if (isListedSite(blocker, page.url())) return;
    blocker.onFrameNavigated(frame).catch(() => {});
  };

  // A frame is looked at once, since frames can navigate over and over
  // (rotating ads, or a page doing it on purpose)
  const onFrame = (frame: Frame) => {
    if (frame === page.mainFrame()) return;
    if (framesSeen.has(frame) || frames >= MAX_FRAMES) return;
    framesSeen.add(frame);
    frames++;
    lookAt(frame);
  };

  // The page itself is looked at once each page it shows has loaded. Pages can
  // move on to others (bot checks, consent tools), but an address that changes
  // without a new page (history changes, links within the page) needs no
  // second look.
  const onLoad = () => lookAt(page.mainFrame());

  page.on("framenavigated", onFrame);
  page.on("domcontentloaded", onLoad);
  if (page.url() !== "about:blank") onLoad();

  return () => {
    page.off("framenavigated", onFrame);
    page.off("domcontentloaded", onLoad);
  };
}

const RESOURCE_SELECTOR = [
  "script[src]",
  "iframe[src]",
  "frame[src]",
  "img",
  "source[src]",
  "video[src]",
  "audio[src]",
  "embed[src]",
  "object[data]",
  "link[href]",
].join(",");

const LINK_RELS = [
  "stylesheet",
  "preload",
  "modulepreload",
  "prefetch",
  "icon",
];

// What a preloaded resource is, from its "as", in the lists' terms
const PRELOAD_TYPES: Record<string, string> = {
  image: "image",
  script: "script",
  style: "stylesheet",
  font: "font",
};

const MAX_ELEMENTS = 5_000;

// Takes out the elements whose resource the lists would block: ad frames and
// images, so they're not in the screenshot or PDF, and ad scripts and styles,
// since monolith downloads everything the page's HTML still names. Returns how
// many were removed.
export async function removeAdElements(page: Page, blocker: PlaywrightBlocker) {
  const sourceUrl = page.url();
  if (isListedSite(blocker, sourceUrl)) return 0;

  const found = await page
    .evaluate(
      ({ selector, rels, preloadTypes, max }) => {
        const resources: { url: string; type: string }[] = [];
        const seen = new Set<string>();

        for (const el of Array.from(document.querySelectorAll(selector))) {
          if (resources.length >= max) break;
          // Such as a <link> inside an SVG
          if (!(el instanceof HTMLElement)) continue;

          let url = "";
          let type = "other";
          const tag = el.tagName.toLowerCase();

          if (tag === "script") {
            url = (el as HTMLScriptElement).src;
            type = "script";
          } else if (tag === "iframe" || tag === "frame") {
            url = (el as HTMLIFrameElement).src;
            type = "sub_frame";
          } else if (tag === "img") {
            const img = el as HTMLImageElement;
            url = img.currentSrc || img.src;
            type = "image";
          } else if (tag === "link") {
            const link = el as HTMLLinkElement;
            const rel = link.rel.toLowerCase().split(/\s+/);
            if (!rel.some((r) => rels.includes(r))) continue;
            url = link.href;
            if (rel.includes("stylesheet")) type = "stylesheet";
            else if (rel.includes("modulepreload")) type = "script";
            else type = preloadTypes[link.as] ?? "other";
          } else if (tag === "object") {
            url = (el as HTMLObjectElement).data;
            type = "object";
          } else {
            url = (el as HTMLSourceElement).src;
            type = "media";
          }

          if (!/^https?:/.test(url) || seen.has(url)) continue;
          seen.add(url);
          resources.push({ url, type });
        }

        return resources;
      },
      {
        selector: RESOURCE_SELECTOR,
        rels: LINK_RELS,
        preloadTypes: PRELOAD_TYPES,
        max: MAX_ELEMENTS,
      }
    )
    .catch(() => [] as { url: string; type: string }[]);

  const ads = found
    .filter(({ url, type }) => {
      try {
        return blocker.match(
          Request.fromRawDetails({ url, sourceUrl, type: type as any })
        ).match;
      } catch {
        return false;
      }
    })
    .map(({ url }) => url);

  if (ads.length === 0) return 0;

  const removed = await page
    .evaluate(
      ({ selector, ads }) => {
        const urls = new Set(ads);
        let removed = 0;

        for (const el of Array.from(document.querySelectorAll(selector))) {
          if (!(el instanceof HTMLElement)) continue;
          const url =
            (el as HTMLImageElement).currentSrc ||
            (el as HTMLScriptElement).src ||
            (el as HTMLLinkElement).href ||
            (el as HTMLObjectElement).data;

          if (url && urls.has(url)) {
            el.remove();
            removed++;
          }
        }

        return removed;
      },
      { selector: RESOURCE_SELECTOR, ads }
    )
    .catch(() => 0);

  return removed;
}
