/**
 * Single source of truth for the extension manifest.
 *
 * Every browser gets the same manifest apart from the handful of keys collected
 * in `targets` below. The vite plugin in vite.config.ts writes the result into
 * the build output, so there is no manifest.json checked into the repo. The same
 * plugin writes `version` out to version.xcconfig for the Safari Xcode project,
 * which cannot read this file itself.
 */

/**
 * `default` is the Chrome and Firefox build (`dist/`), which the two browsers
 * share, so it carries the keys for both. `safari` is `dist-safari/`.
 */
export type ManifestTarget = "default" | "safari";

type TargetOptions = {
  /** `minimum_chrome_version`, left off where it means nothing. */
  minimumChromeVersion?: string;
  /** Safari web extensions have no bookmarks API. */
  bookmarks: boolean;
  /** Chrome runs the background as a service worker; the others use `scripts`. */
  serviceWorker: boolean;
  /** Address bar keyword, which Safari does not support. */
  omnibox: boolean;
  browserSpecificSettings: Record<string, unknown>;
};

const targets: Record<ManifestTarget, TargetOptions> = {
  default: {
    minimumChromeVersion: "121",
    bookmarks: true,
    serviceWorker: true,
    omnibox: true,
    browserSpecificSettings: {
      gecko: {
        id: "jordanlinkwarden@gmail.com",
        // data_collection_permissions needs Firefox 140, and Firefox 127 and
        // older refuse to install a manifest that has it.
        strict_min_version: "140.0",
        // What goes to the user's Linkwarden instance: sign-in credentials,
        // the tab's URL, and its title and optional screenshot.
        data_collection_permissions: {
          required: [
            "authenticationInfo",
            "browsingActivity",
            "websiteContent",
          ],
        },
      },
    },
  },
  safari: {
    bookmarks: false,
    serviceWorker: false,
    omnibox: false,
    browserSpecificSettings: {
      safari: {
        strict_min_version: "15.4",
      },
    },
  },
};

/**
 * The version for every target, including Safari: the vite plugin mirrors this
 * into `version.xcconfig`, which the Xcode project reads as its base
 * configuration. Bump it here and nowhere else.
 */
export const version = "1.5.7";

const icons = {
  "16": "16.png",
  "32": "32.png",
  "48": "48.png",
  "128": "128.png",
};

export function buildManifest(target: ManifestTarget) {
  const options = targets[target];

  return {
    manifest_version: 3,
    ...(options.minimumChromeVersion
      ? { minimum_chrome_version: options.minimumChromeVersion }
      : {}),
    name: "Linkwarden",
    description:
      "Save webpages, capture screenshots, and organize links in your Linkwarden collections.",
    homepage_url: "https://linkwarden.app/",
    version,
    action: {
      default_popup: "index.html",
      default_icon: icons,
      default_title: "Linkwarden",
    },
    options_ui: {
      page: "src/pages/Options/options.html",
      browser_style: false,
      // Embedded, Chrome's "Options" lands on the extension's details page
      // (On/off, permissions, ...) with the form behind a link at the bottom.
      open_in_tab: true,
    },
    icons,
    permissions: [
      "storage",
      "scripting",
      "activeTab",
      "tabs",
      ...(options.bookmarks ? ["bookmarks"] : []),
      "contextMenus",
    ],
    host_permissions: ["<all_urls>"],
    background: {
      ...(options.serviceWorker ? { service_worker: "background.js" } : {}),
      scripts: ["background.js"],
      type: "module",
    },
    content_security_policy: {
      extension_pages:
        "script-src 'self'; object-src 'self'; connect-src 'self' http: https:;",
    },
    ...(options.omnibox ? { omnibox: { keyword: "lw" } } : {}),
    commands: {
      _execute_action: {
        suggested_key: { default: "Ctrl+Shift+F", mac: "Command+Shift+Y" },
      },
    },
    browser_specific_settings: options.browserSpecificSettings,
  };
}

export function resolveTarget(value = process.env.EXT_TARGET): ManifestTarget {
  if (value === undefined || value === "default") return "default";
  if (value === "safari") return "safari";
  throw new Error(
    `Unknown EXT_TARGET "${value}". Expected "default" or "safari".`
  );
}
