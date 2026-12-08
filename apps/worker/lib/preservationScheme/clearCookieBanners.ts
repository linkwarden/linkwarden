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
  // Rules run their code in the page itself, so no eval messages are sent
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
// How often each frame's messages are collected
const POLL_INTERVAL_MS = 100;

// autoconsent sends its messages through window.autoconsentSendMessage. They
// wait in the page until they're collected, rather than the page being given
// a function that calls the worker, which a page could call faster than the
// worker can answer, for as long as it stays open. The page shares
// autoconsent's world, so it can add its own messages, but only so many are
// kept and collected at a time.
const OUTBOX = "__linkwardenAutoconsentOutbox";
const MAX_WAITING_MESSAGES = 1_000;
const MAX_MESSAGES_PER_POLL = 50;
const MAX_POLL_LENGTH = 1_000_000;

const withOutbox = (script: string) => `(() => {
  if ("autoconsentReceiveMessage" in window) return;
  const outbox = [];
  window.autoconsentSendMessage = (message) => {
    if (outbox.length < ${MAX_WAITING_MESSAGES}) outbox.push(message);
    return Promise.resolve();
  };
  window.${OUTBOX} = () => {
    try {
      return JSON.stringify(outbox.splice(0, ${MAX_MESSAGES_PER_POLL}));
    } catch {
      return "[]";
    }
  };
${script}
})()`;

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
      script: withOutbox(
        fs.readFileSync(path.join(dist, "autoconsent.playwright.js"), "utf8")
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
  // autoconsent asks for its rules once, and is told to reject or hide a
  // banner once, however many times the page asks
  initialized?: boolean;
  optingOut?: boolean;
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

  // Resolves to whether the frame handled the message without an error.
  // Nothing comes back from the page, whatever it has put in autoconsent's
  // place.
  const send = (frame: Frame, message: BackgroundMessage) =>
    frame
      .evaluate(async (message) => {
        await (window as any).autoconsentReceiveMessage?.(message);
      }, message)
      .then(
        () => true,
        () => false
      );

  const inject = async (frame: Frame) => {
    const url = frame.url();
    const known = frames.get(frame);
    if (!active) return;

    // A script changing the address keeps the page, and the autoconsent
    // running in it. The address can't tell, since a reload keeps it too.
    if (
      known &&
      (await frame
        .evaluate(() => "autoconsentReceiveMessage" in window)
        .catch(() => false))
    ) {
      known.url = url;
      return;
    }

    // A frame that moves on mid-click was most likely moved on by the click,
    // as consent tools reload the page once a choice is made, and its last
    // messages went with it
    if (known?.status === "acting") cleared = true;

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

  // Rejects or hides the banner, where accepting it isn't possible or didn't
  // work. An error means no result is coming to say it's done.
  const optOut = async (frame: Frame, state: FrameState) => {
    if (state.optingOut || frames.get(frame) !== state) return;
    state.optingOut = true;

    if (!(await send(frame, { type: "optOut" }))) state.status = "finished";
  };

  // Messages are only collected from frames given the script, but the page
  // can add to them, so each one is checked
  const handleMessage = async (
    frame: Frame,
    state: FrameState,
    message: unknown
  ) => {
    if (!active || frames.get(frame) !== state) return;
    if (typeof message !== "object" || message === null) return;

    const msg = message as ContentScriptMessage;

    switch (msg.type) {
      case "init":
        if (state.initialized) return;
        state.initialized = true;

        await send(frame, {
          type: "initResp",
          config,
          rules: { autoconsent: rulesFor(state.url, !frame.parentFrame()) },
        });
        return;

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

        // An error means no result is coming to fall back from
        const accepting =
          canAccept(msg.cmp) && (await send(frame, { type: "optIn" }));
        if (!accepting) await optOut(frame, state);
        return;
      }

      case "optInResult":
        if (typeof msg.result !== "boolean" || state.status !== "acting") {
          return;
        }

        if (msg.result) {
          cleared = true;
          state.status = "finished";
          return;
        }

        // Accepting didn't work, so reject or hide it instead
        await optOut(frame, state);
        return;

      case "optOutResult":
        if (typeof msg.result !== "boolean" || state.status !== "acting") {
          return;
        }

        if (msg.result) cleared = true;
        state.status = "finished";
        return;

      case "autoconsentDone":
        cleared = true;
        state.status = "finished";
        return;
    }
  };

  const polling = new Set<Frame>();

  // Collects a frame's waiting messages and handles them in order. A frame
  // that doesn't answer holds up only itself, since the loop below doesn't
  // wait on it.
  const poll = async (frame: Frame, state: FrameState) => {
    polling.add(frame);

    try {
      const batch = await frame
        .evaluate(
          ({ outbox, maxLength }) => {
            const batch = (window as any)[outbox]?.();
            return typeof batch === "string" && batch.length <= maxLength
              ? batch
              : "[]";
          },
          { outbox: OUTBOX, maxLength: MAX_POLL_LENGTH }
        )
        .catch(() => "[]");

      let messages: unknown = [];
      try {
        messages = JSON.parse(batch);
      } catch {}

      if (!Array.isArray(messages)) return;

      for (const message of messages) {
        await handleMessage(frame, state, message);
      }
    } finally {
      polling.delete(frame);
    }
  };

  page.on("framenavigated", inject);
  const started = Date.now();
  page.frames().forEach(inject);

  try {
    while (Date.now() - started < ACTION_TIMEOUT_MS) {
      for (const [frame, state] of frames) {
        if (frame.isDetached()) {
          // Taken away mid-click, most likely by the click
          if (state.status === "acting") cleared = true;
          frames.delete(frame);
        } else if (state.status !== "finished" && !polling.has(frame)) {
          poll(frame, state).catch(() => {});
        }
      }

      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));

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
    }
  } finally {
    active = false;
    page.off("framenavigated", inject);
  }

  // Banners fade out, and some pages reload once a choice is made
  if (cleared) await page.waitForTimeout(1_000).catch(() => {});

  return cleared;
}
