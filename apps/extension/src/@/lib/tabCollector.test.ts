import { describe, expect, it, vi } from "vitest";
import { deduplicationKey } from "./linkSelection";
import {
  deduplicateTabs,
  mapSelectedTabIds,
  TabCollector,
} from "./tabCollector";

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
    const later = {
      ...tab(1, 10, 2, 7),
      favIconUrl: "https://example.com/favicon.ico",
    };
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
    expect(snapshot[1]).toMatchObject({
      title: "Tab 1",
      favIconUrl: "https://example.com/favicon.ico",
    });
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

describe("deduplicationKey", () => {
  it("matches Reader View and trailing-slash variants while preserving queries and fragments", () => {
    expect(
      deduplicationKey(
        "about:reader?url=https%3A%2F%2Fexample.com%2Fpage%2F%3Fx%3D1%23top"
      )
    ).toBe(deduplicationKey("https://example.com/page?x=1#top"));
    expect(deduplicationKey("https://example.com/page?x=2#top")).not.toBe(
      deduplicationKey("https://example.com/page?x=1#top")
    );
    expect(deduplicationKey("file:///tmp/a")).toBeNull();
  });
});

describe("deduplicateTabs", () => {
  it("retains the clicked tab and keeps IDs of every matching URL", () => {
    const collector = new TabCollector({} as typeof chrome);
    const first = tab(1, 1, 0, 3);
    const second = tab(2, 2, 0, 4);
    first.url = "https://example.com/article/";
    second.url = "https://example.com/article";
    const other = tab(3, 1, 1, -1);
    other.url = "https://example.com/article?different=1";
    const snapshot = collector.createSnapshot([first, other, second]);
    const result = deduplicateTabs(snapshot, 2);
    expect(result.map((item) => item.id)).toEqual([3, 2]);
    expect(mapSelectedTabIds(result, [1])).toEqual([2]);
    expect(mapSelectedTabIds(result, [1, 2])).toEqual([2]);
    expect(result[1]).toMatchObject({
      duplicate: true,
      duplicateIds: [1, 2],
      windowId: 2,
    });
    expect(deduplicateTabs(snapshot, 3).map((item) => item.id)).toEqual([1, 3]);
  });
});
