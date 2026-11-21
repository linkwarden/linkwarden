import {
  deduplicateTabs,
  mapSelectedTabIds,
  TabCollector,
} from "../../@/lib/tabCollector";
import { bookmarkableUrl } from "../../@/lib/bookmarkableUrl";

const ids = {
  root: "bulk-tabs",
  tab: "bulk-tab",
  selected: "bulk-selected",
  group: "bulk-group",
  choose: "bulk-choose",
};

type FirefoxMenus = typeof chrome.contextMenus & {
  onShown: {
    addListener: (
      listener: (info: { contexts: string[] }, tab?: chrome.tabs.Tab) => void
    ) => void;
  };
  onHidden: { addListener: (listener: () => void) => void };
  refresh: () => Promise<void>;
};

export function registerTabMenu(browser: typeof chrome) {
  const menus = browser.contextMenus as FirefoxMenus;
  if (!menus.onShown || !menus.refresh) return;
  const collector = new TabCollector(browser);
  let menuGeneration = 0;
  let highlightedIds: number[] = [];

  browser.runtime.onInstalled.addListener(() => {
    menus.create({ id: ids.root, title: "Linkwarden", contexts: ["tab"] });
    menus.create({
      id: ids.tab,
      parentId: ids.root,
      title: "Send tab",
      contexts: ["tab"],
      visible: false,
    });
    menus.create({
      id: ids.selected,
      parentId: ids.root,
      title: "Send selected tabs",
      contexts: ["tab"],
      visible: false,
    });
    menus.create({
      id: ids.group,
      parentId: ids.root,
      title: "Send group",
      contexts: ["tab"],
      visible: false,
    });
    menus.create({
      id: ids.choose,
      parentId: ids.root,
      title: "Choose tabs",
      contexts: ["tab"],
    });
  });

  menus.onHidden.addListener(() => {
    menuGeneration++;
  });
  menus.onShown.addListener((info, tab) => {
    if (!info.contexts.includes("tab") || !tab || tab.incognito) return;
    const generation = ++menuGeneration;
    const started = performance.now();
    highlightedIds = [];
    void (async () => {
      try {
        await Promise.all([
          menus.update(ids.tab, { visible: false }),
          menus.update(ids.selected, { visible: false }),
          menus.update(ids.group, { visible: false }),
        ]);
        if (generation !== menuGeneration) return;
        await menus.refresh();
        const [selected, group] = await Promise.all([
          collector.getHighlightedTabs(tab.windowId),
          tab.groupId !== undefined && tab.groupId !== -1
            ? browser.tabGroups.get(tab.groupId).catch(() => undefined)
            : Promise.resolve(undefined),
        ]);
        if (generation !== menuGeneration) return;
        highlightedIds = selected.flatMap((item) =>
          item.id === undefined || !bookmarkableUrl(item.url) ? [] : [item.id]
        );
        const eligible = !!bookmarkableUrl(tab.url);
        await Promise.all([
          menus.update(ids.tab, { visible: eligible }),
          menus.update(ids.selected, {
            visible: eligible && highlightedIds.length > 1,
            title: `Send selected tabs (${highlightedIds.length})`,
          }),
          menus.update(ids.group, {
            visible: eligible && !!group,
            title: `Send group “${group?.title || "Unnamed group"}”`,
          }),
        ]);
        if (generation !== menuGeneration) return;
        await menus.refresh();
        console.debug(
          `Linkwarden menu update: ${(performance.now() - started).toFixed(
            1
          )} ms`
        );
      } catch (error) {
        console.error("Could not update Linkwarden tab menu", error);
      }
    })();
  });

  menus.onClicked.addListener((info, tab) => {
    if (
      ![ids.tab, ids.selected, ids.group, ids.choose].includes(
        String(info.menuItemId)
      )
    )
      return;
    if (!tab || tab.id === undefined || tab.incognito) return;
    const action = String(info.menuItemId);
    const selectedAtClick = [...highlightedIds];
    void (async () => {
      try {
        const [tabs, groups] = await Promise.all([
          collector.getTabsInAllWindows(),
          collector.getGroupsInAllWindows(),
        ]);
        const snapshot = collector
          .createSnapshot(tabs)
          .filter((item) => bookmarkableUrl(item.url));
        let selectedIds = [tab.id!];
        if (action === ids.selected)
          selectedIds = selectedAtClick.filter((id) =>
            snapshot.some((item) => item.id === id)
          );
        if (action === ids.group)
          selectedIds = snapshot
            .filter((item) => item.groupId === tab.groupId)
            .map((item) => item.id);
        const uniqueTabs = deduplicateTabs(snapshot, tab.id!);
        selectedIds = mapSelectedTabIds(uniqueTabs, selectedIds);
        const key = `tab-picker-${crypto.randomUUID()}`;
        await browser.storage.session.set({
          [key]: {
            tabs: uniqueTabs,
            windowIds: [...new Set(snapshot.map((item) => item.windowId))],
            groups,
            selectedIds,
            sourceWindowId: tab.windowId,
          },
        });
        try {
          await browser.windows.create({
            url: browser.runtime.getURL(
              `src/pages/Picker/picker.html?key=${encodeURIComponent(key)}`
            ),
            type: "popup",
            width: 960,
            height: 720,
          });
        } catch (error) {
          await browser.storage.session.remove(key);
          throw error;
        }
      } catch (error) {
        console.error("Could not open tab picker", error);
      }
    })();
  });
}
