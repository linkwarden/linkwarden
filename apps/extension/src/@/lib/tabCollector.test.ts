import { describe, expect, it, vi } from "vitest";
import { TabCollector } from "./tabCollector";

function tab(
  id: number,
  windowId: number,
  index: number,
  groupId: number,
  incognito = false
): chrome.tabs.Tab {
  return {
    id,
    windowId,
    index,
    groupId,
    incognito,
    title: `Tab ${id}`,
    url: "https://example.com",
  } as chrome.tabs.Tab;
}

describe("TabCollector", () => {
  it("collects groups once and excludes private tabs", async () => {
    const query = vi.fn(async ({ groupId }: { groupId: number }) => {
      if (groupId === 5) return [tab(1, 1, 2, 5), tab(2, 1, 0, 5, true)];
      return [tab(1, 1, 2, 5), tab(3, 2, 0, 6)];
    });
    const collector = new TabCollector({
      tabs: { query },
    } as unknown as typeof chrome);

    const result = await collector.getTabsInGroups([5, 6, 5, -1]);
    expect(query).toHaveBeenCalledTimes(2);
    expect(result.map((item) => item.id)).toEqual([1, 3]);
  });

  it("snapshots tabs in window order and deduplicates by ID, not URL", () => {
    const collector = new TabCollector({} as typeof chrome);
    const later = tab(1, 10, 2, 7);
    const first = tab(2, 10, 0, 7);
    const otherWindow = tab(3, 11, 0, 8);
    const snapshot = collector.createSnapshot([
      later,
      otherWindow,
      first,
      later,
      tab(4, 10, 1, 7, true),
    ]);
    later.title = "Changed";

    expect(snapshot.map((item) => item.id)).toEqual([2, 1, 3]);
    expect(snapshot[1].title).toBe("Tab 1");
    expect(snapshot.map((item) => item.url)).toEqual([
      "https://example.com",
      "https://example.com",
      "https://example.com",
    ]);
  });

  it("filters private windows from all-window tabs and groups", async () => {
    const windows = [
      { id: 1, incognito: false, tabs: [tab(1, 1, 0, 5)] },
      { id: 2, incognito: true, tabs: [tab(2, 2, 0, 6, true)] },
    ];
    const query = vi.fn(async ({ windowId }: { windowId: number }) => [
      { id: 5, windowId },
    ]);
    const collector = new TabCollector({
      windows: { getAll: vi.fn(async () => windows) },
      tabGroups: { query },
    } as unknown as typeof chrome);

    expect(
      (await collector.getTabsInAllWindows()).map((item) => item.id)
    ).toEqual([1]);
    expect(await collector.getGroupsInAllWindows()).toEqual([
      { id: 5, windowId: 1 },
    ]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("queries highlighted tabs in the requested window", async () => {
    const query = vi.fn(async () => [tab(1, 9, 0, -1)]);
    const collector = new TabCollector({
      tabs: { query },
    } as unknown as typeof chrome);
    await collector.getHighlightedTabs(9);
    expect(query).toHaveBeenCalledWith({ windowId: 9, highlighted: true });
  });
});
