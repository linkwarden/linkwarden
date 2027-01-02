import { createBookmarkSnapshot } from "../../@/lib/bookmarkCollector";
import { TabCollector } from "../../@/lib/tabCollector";
import { openPicker } from "./openPicker";

const menuId = "bulk-bookmarks";

export function registerBookmarkMenu(browser: typeof chrome) {
  // Firefox exposes this context through menus and its contextMenus alias.
  const menus =
    browser.contextMenus as unknown as typeof globalThis.browser.menus;
  if (!menus.onShown || !browser.bookmarks?.getTree) return;

  browser.runtime.onInstalled.addListener(() => {
    menus.create({
      id: menuId,
      title: "Send to Linkwarden",
      contexts: ["bookmark"],
    });
  });

  const collector = new TabCollector(browser);
  menus.onClicked.addListener((info) => {
    if (info.menuItemId !== menuId || !info.bookmarkId) return;
    const bookmarkId = info.bookmarkId;
    void (async () => {
      const [roots, tabs] = await Promise.all([
        browser.bookmarks.getTree(),
        collector.getTabsInAllWindows().catch(() => []),
      ]);
      await openPicker(
        browser,
        createBookmarkSnapshot(roots, bookmarkId, tabs)
      );
    })().catch((error) =>
      console.error("Could not open bookmark picker", error)
    );
  });
}
