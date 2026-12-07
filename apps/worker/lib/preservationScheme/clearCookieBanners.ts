import fs from "fs";
import path from "path";
import type { Frame, Page } from "playwright";
import type {
  AutoConsentCMPRule,
  BackgroundMessage,
  Config,
  ContentScriptMessage,
} from "@duckduckgo/autoconsent";

// Clears cookie banners with DuckDuckGo's autoconsent before a page is
// captured. Where a site's rule knows how, the banner is accepted. Otherwise
// it's rejected or hidden, or for a banner no rule covers, its reject, OK or
// accept button is clicked, whichever it has, in that order.

const config: Config = {
  enabled: true,
  // Nothing is clicked until handleMessage says which button
  autoAction: null,
  disabledCmps: [],
  // The page has already loaded, so there's nothing to hide ahead of time
  enablePrehide: false,
  enableCosmeticRules: true,
  enableGeneratedRules: true,
  // The page has already settled, and each retry past this one waits for the
  // page to change, for up to a minute
  detectRetries: 1,
  isMainWorld: true,
  prehideTimeout: 2000,
  // Only reports what it finds, the banner search below is what clicks
  enableHeuristicDetection: false,
  enablePopupMutationObserver: false,
  visualTest: false,
  logs: {
    lifecycle: false,
    rulesteps: false,
    detectionsteps: false,
    evals: false,
    errors: false,
    messages: false,
    waits: false,
  },
  performanceLoggingEnabled: false,
  heuristicPopupSearchTimeout: 2000,
  enableHeuristicHitTest: true,
  // For a banner no rule covers: reject, else OK, else accept
  heuristicMode: "tier2",
};

// A frame that finds a consent tool but no banner gives no sign that it's
// done, so this is how long it gets
const DETECT_TIMEOUT_MS = 3_000;
// How long clicking through a banner may take
const ACTION_TIMEOUT_MS = 10_000;
// How many times the script is given to frames inside the page, since
// ad-heavy pages open and reload frames all the time
const MAX_FRAME_INJECTIONS = 30;

type Assets = {
  script: string;
  rules: AutoConsentCMPRule[];
  // Rules by name, with whether they have steps for accepting
  accepts: Map<string, boolean>;
  patterns: Map<string, RegExp | null>;
};

let assets: Assets | undefined;

function loadAssets(): Assets {
  if (!assets) {
    // The Playwright build sits next to the package's main file, but isn't in
    // its exports
    const dist = path.dirname(require.resolve("@duckduckgo/autoconsent"));
    const rules = JSON.parse(
      fs.readFileSync(
        require.resolve("@duckduckgo/autoconsent/rules/rules.json"),
        "utf8"
      )
    ) as { autoconsent: AutoConsentCMPRule[] };

    assets = {
      script: fs.readFileSync(
        path.join(dist, "autoconsent.playwright.js"),
        "utf8"
      ),
      // The full rules, since the compact ones have no steps for accepting
      rules: rules.autoconsent,
      accepts: new Map(
        rules.autoconsent.map((rule) => [
          rule.name,
          Boolean(rule.optIn?.length),
        ])
      ),
      patterns: new Map(),
    };
  }

  return assets;
}

// The rules autoconsent would run in this frame (see checkRunContext in its
// lib/cmps/base.ts), so each frame is sent only those
function rulesFor(url: string, isTop: boolean) {
  const { rules, patterns } = loadAssets();

  return rules.filter((rule) => {
    const context = { main: true, frame: false, ...rule.runContext };
    if (isTop ? !context.main : !context.frame) return false;
    if (!context.urlPattern) return true;

    if (!patterns.has(context.urlPattern)) {
      let pattern: RegExp | null = null;
      try {
        pattern = new RegExp(context.urlPattern);
      } catch {}
      patterns.set(context.urlPattern, pattern);
    }

    return Boolean(patterns.get(context.urlPattern)?.test(url));
  });
}

// Accepting with a rule that has no steps for it succeeds without a click
function canAccept(cmp: unknown) {
  if (typeof cmp !== "string") return false;

  // The search for banners no rule covers can't accept, it picks its own
  // button (see heuristicMode)
  if (cmp.startsWith("HEURISTIC")) return false;

  // Consent tools autoconsent handles in its own code rather than a rule can
  return loadAssets().accepts.get(cmp) ?? true;
}

type FrameState = {
  url: string;
  status: "started" | "nothing" | "detected" | "acting" | "finished";
};

let loadFailureLogged = false;

// Returns whether a banner was clicked or hidden. It never throws, since a
// banner left in place shouldn't cost the rest of the archive.
export default async function clearCookieBanners(page: Page) {
  if (process.env.DISABLE_COOKIE_BANNER_REMOVAL === "true") return false;

  let script: string;
  try {
    script = loadAssets().script;
  } catch (err) {
    if (!loadFailureLogged) {
      loadFailureLogged = true;
      console.error("Couldn't load the cookie banner rules:", err);
    }
    return false;
  }

  const frames = new Map<Frame, FrameState>();
  let injections = 0;
  let active = true;
  let cleared = false;

  // Resolves to whether the frame handled the message without an error
  const send = (frame: Frame, message: BackgroundMessage) =>
    frame
      .evaluate(
        (message) => (window as any).autoconsentReceiveMessage?.(message),
        message
      )
      .then(
        () => true,
        () => false
      );

  const inject = async (frame: Frame) => {
    const url = frame.url();
    const known = frames.get(frame);
    if (!active || known?.url === url) return;

    // A script changing the address keeps the page, and the autoconsent
    // running in it
    if (
      known &&
      (await frame
        .evaluate(() => "autoconsentReceiveMessage" in window)
        .catch(() => false))
    ) {
      known.url = url;
      return;
    }

    // Whatever the frame showed before is gone
    frames.delete(frame);

    if (
      !active ||
      frame.isDetached() ||
      !/^https?:/.test(url) ||
      (frame.parentFrame() && injections >= MAX_FRAME_INJECTIONS)
    ) {
      return;
    }

    const state: FrameState = { url, status: "started" };
    frames.set(frame, state);
    if (frame.parentFrame()) injections++;

    await frame.evaluate(script).catch(() => {
      state.status = "finished";
    });
  };

  // The page can call this too, so messages are only taken from frames given
  // the script
  const handleMessage = async (frame: Frame, message: unknown) => {
    const state = frames.get(frame);
    if (!active || !state) return;
    if (typeof message !== "object" || message === null) return;

    const msg = message as ContentScriptMessage;

    switch (msg.type) {
      case "init":
        await send(frame, {
          type: "initResp",
          config,
          rules: { autoconsent: rulesFor(state.url, !frame.parentFrame()) },
        });
        return;

      case "eval": {
        if (typeof msg.code !== "string") return;

        let result: unknown = false;
        try {
          result = await frame.evaluate(msg.code);
        } catch {}

        await send(frame, { type: "evalResp", id: msg.id, result });
        return;
      }

      case "report":
        if (
          state.status === "started" &&
          msg.state?.lifecycle === "nothingDetected"
        ) {
          state.status = "nothing";
        }
        return;

      case "cmpDetected":
        if (state.status === "started" || state.status === "nothing") {
          state.status = "detected";
        }
        return;

      case "popupFound": {
        if (typeof msg.cmp !== "string") return;
        if (state.status === "acting" || state.status === "finished") return;
        state.status = "acting";

        // An error means no result is coming, either to fall back from or to
        // say it's done
        const accepting =
          canAccept(msg.cmp) && (await send(frame, { type: "optIn" }));
        if (!accepting && !(await send(frame, { type: "optOut" }))) {
          state.status = "finished";
        }
        return;
      }

      case "optInResult":
        if (typeof msg.result !== "boolean") return;

        if (msg.result) {
          cleared = true;
          state.status = "finished";
          return;
        }

        // Accepting didn't work, so reject or hide it instead
        if (!(await send(frame, { type: "optOut" }))) {
          state.status = "finished";
        }
        return;

      case "optOutResult":
        if (typeof msg.result !== "boolean") return;
        if (msg.result) cleared = true;
        state.status = "finished";
        return;

      case "autoconsentDone":
        cleared = true;
        state.status = "finished";
        return;
    }
  };

  try {
    await page.exposeBinding("autoconsentSendMessage", ({ frame }, message) =>
      handleMessage(frame, message)
    );
  } catch {
    return false;
  }

  page.on("framenavigated", inject);
  const started = Date.now();
  page.frames().forEach(inject);

  try {
    while (Date.now() - started < ACTION_TIMEOUT_MS) {
      const statuses = [...frames]
        .filter(([frame]) => !frame.isDetached())
        .map(([, state]) => state.status);

      // Every frame found nothing or is done with its banner
      if (statuses.every((s) => s === "nothing" || s === "finished")) break;

      // Frames still looking have had their time, and none is clicking
      if (
        Date.now() - started > DETECT_TIMEOUT_MS &&
        !statuses.includes("acting")
      ) {
        break;
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    active = false;
    page.off("framenavigated", inject);
  }

  // Banners fade out, and some pages reload once a choice is made
  if (cleared) await page.waitForTimeout(1_000).catch(() => {});

  return cleared;
}
