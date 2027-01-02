import { linksByUrl, usableFaviconUrl, type PickerLink } from "./linkSelection";
import { getBrowser } from "./utils";

export interface CollectedTab extends PickerLink<number> {
  windowId: number;
  index: number;
  groupId: number;
  favIconUrl?: string;
  duplicateIds?: number[];
  duplicateSources?: { id: number; windowId: number; groupId: number }[];
}

export class TabCollector {
  constructor(private readonly browser: typeof chrome = getBrowser()) {}

  async getTabsInWindow(windowId: number): Promise<chrome.tabs.Tab[]> {
    const tabs = await this.browser.tabs.query({ windowId });
    return tabs.filter((tab) => !tab.incognito);
  }

  async getHighlightedTabs(windowId: number): Promise<chrome.tabs.Tab[]> {
    const tabs = await this.browser.tabs.query({ windowId, highlighted: true });
    return tabs.filter((tab) => !tab.incognito);
  }

  async getTabsInAllWindows(): Promise<chrome.tabs.Tab[]> {
    const windows = await this.browser.windows.getAll({
      populate: true,
      windowTypes: ["normal"],
    });
    return windows
      .filter((window) => !window.incognito)
      .flatMap((window) => window.tabs ?? [])
      .filter((tab) => !tab.incognito);
  }

  async getTabsInGroup(groupId: number): Promise<chrome.tabs.Tab[]> {
    if (groupId === -1) return [];
    const tabs = await this.browser.tabs.query({ groupId });
    return tabs.filter((tab) => !tab.incognito);
  }

  async getTabsInGroups(groupIds: number[]): Promise<chrome.tabs.Tab[]> {
    const batches = await Promise.all(
      [...new Set(groupIds)].map((groupId) => this.getTabsInGroup(groupId))
    );
    const tabsById = new Map<number, chrome.tabs.Tab>();
    for (const tab of batches.flat()) {
      if (tab.id !== undefined && !tabsById.has(tab.id)) {
        tabsById.set(tab.id, tab);
      }
    }
    return [...tabsById.values()];
  }

  async getGroupsInWindow(
    windowId: number
  ): Promise<chrome.tabGroups.TabGroup[]> {
    const window = await this.browser.windows.get(windowId);
    if (window.incognito) return [];
    return this.browser.tabGroups.query({ windowId });
  }

  async getGroupsInAllWindows(): Promise<chrome.tabGroups.TabGroup[]> {
    const windows = await this.browser.windows.getAll({
      windowTypes: ["normal"],
    });
    const groups = await Promise.all(
      windows
        .filter((window) => !window.incognito && window.id !== undefined)
        .map((window) => this.browser.tabGroups.query({ windowId: window.id }))
    );
    return groups.flat();
  }

  createSnapshot(tabs: chrome.tabs.Tab[]): CollectedTab[] {
    const tabsById = new Map<number, CollectedTab>();
    for (const tab of tabs) {
      if (tab.id === undefined || tab.incognito || tabsById.has(tab.id))
        continue;
      tabsById.set(tab.id, {
        id: tab.id,
        windowId: tab.windowId,
        index: tab.index,
        groupId: tab.groupId,
        title: tab.title,
        url: tab.url,
        favIconUrl: usableFaviconUrl(tab.favIconUrl),
      });
    }
    const windows = new Map<number, CollectedTab[]>();
    for (const tab of tabsById.values()) {
      const windowTabs = windows.get(tab.windowId) ?? [];
      windowTabs.push(tab);
      windows.set(tab.windowId, windowTabs);
    }
    return [...windows.values()].flatMap((windowTabs) =>
      windowTabs.sort((a, b) => a.index - b.index)
    );
  }
}

/** Collapse matching bookmark URLs, retaining the clicked tab when present. */
export function deduplicateTabs(
  tabs: CollectedTab[],
  clickedTabId: number
): CollectedTab[] {
  const chosen = new Map<number, CollectedTab>();
  for (const matches of linksByUrl(tabs).values()) {
    const representative =
      matches.find((tab) => tab.id === clickedTabId) ?? matches[0];
    chosen.set(representative.id, {
      ...representative,
      duplicate: matches.length > 1,
      duplicateIds: matches.map((tab) => tab.id),
      duplicateSources: matches.map(({ id, windowId, groupId }) => ({
        id,
        windowId,
        groupId,
      })),
    });
  }
  return tabs.flatMap((tab) => {
    const representative = chosen.get(tab.id);
    return representative ? [representative] : [];
  });
}

export function mapSelectedTabIds(
  tabs: CollectedTab[],
  selectedIds: number[]
): number[] {
  const selected = new Set(selectedIds);
  return tabs
    .filter((tab) =>
      (tab.duplicateIds ?? [tab.id]).some((id) => selected.has(id))
    )
    .map((tab) => tab.id);
}
