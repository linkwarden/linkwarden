import { describe, expect, it } from "vitest";
import { createBookmarkSnapshot } from "./bookmarkCollector";

const tree: chrome.bookmarks.BookmarkTreeNode[] = [
  {
    syncing: false,
    id: "root",
    title: "",
    children: [
      {
        syncing: false,
        id: "outside",
        title: "Outside copy",
        url: "https://site.test/article/",
      },
      {
        syncing: false,
        id: "folder",
        title: "Research",
        children: [
          {
            syncing: false,
            id: "same-origin",
            title: "Another article",
            url: "https://site.test/another",
          },
          {
            syncing: false,
            id: "nested",
            title: "Later",
            children: [
              {
                syncing: false,
                id: "clicked",
                title: "Saved title",
                url: "https://site.test/article",
              },
              {
                syncing: false,
                id: "port",
                title: "Local app",
                url: "https://site.test:8443/app",
              },
              {
                syncing: false,
                id: "special",
                title: "Settings",
                url: "about:config",
              },
              { syncing: false, id: "separator", title: "" },
            ],
          },
        ],
      },
      {
        syncing: false,
        id: "other-folder",
        title: "Reading",
        children: [
          {
            syncing: false,
            id: "other",
            title: "Still available",
            url: "https://other.test/story",
          },
        ],
      },
    ],
  },
];

describe("bookmark picker snapshot", () => {
  it("preselects a folder and its descendants, retaining the copy in that folder", () => {
    const snapshot = createBookmarkSnapshot(tree, "folder", []);
    expect(snapshot.selectedIds).toEqual(["same-origin", "clicked", "port"]);
    expect(snapshot.bookmarks.map((link) => link.id)).toEqual([
      ...snapshot.selectedIds,
      "other",
    ]);
    expect(snapshot.bookmarks[1]).toMatchObject({
      title: "Saved title",
      folderPath: "Research / Later",
      duplicate: true,
      searchText: expect.stringContaining("outside copy"),
    });
    expect(snapshot.tree[0]).toMatchObject({
      id: "outside",
      representativeId: "clicked",
    });
  });

  it("preselects only the clicked bookmark and keeps the other folders searchable", () => {
    const snapshot = createBookmarkSnapshot(tree, "clicked", []);
    expect(snapshot.selectedIds).toEqual(["clicked"]);
    expect(snapshot.bookmarks.map((link) => link.id)).toEqual([
      "same-origin",
      "clicked",
      "port",
      "other",
    ]);
    expect(snapshot.bookmarks[1].searchText).toContain("research / later");
  });

  it("prefers the exact tab icon, then matches origin without mixing ports or private tabs", () => {
    const tabs = [
      {
        url: "https://site.test:8443/app",
        favIconUrl: "https://private.test/icon.png",
        incognito: true,
      },
      {
        url: "https://site.test/home",
        favIconUrl: "https://site.test/base.png",
      },
      {
        url: "https://site.test/article",
        favIconUrl: "https://site.test/exact.png",
      },
    ] as chrome.tabs.Tab[];
    const { bookmarks, favicons } = createBookmarkSnapshot(
      tree,
      "clicked",
      tabs
    );
    const iconFor = (id: string) => {
      const index = bookmarks.find((link) => link.id === id)?.faviconIndex;
      return index === undefined ? undefined : favicons[index];
    };
    expect(iconFor("clicked")).toBe("https://site.test/exact.png");
    expect(iconFor("same-origin")).toBe("https://site.test/base.png");
    expect(iconFor("port")).toBeUndefined();
  });
});
