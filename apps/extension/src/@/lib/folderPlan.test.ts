import { describe, expect, it } from "vitest";
import { createBookmarkSnapshot } from "./bookmarkCollector";
import { collectionPath, planFolders } from "./folderPlan";

describe("bookmark destinations", () => {
  it("drops browser containers by ID and preserves a slash inside a real folder name", () => {
    const bookmark = (id: string) => ({
      id,
      title: id,
      url: "https://" + id + ".test",
      syncing: false,
    });
    const snapshot = createBookmarkSnapshot(
      [
        {
          id: "root________",
          title: "Bookmarks",
          syncing: false,
          children: [
            {
              id: "toolbar_____",
              title: "A localized toolbar name",
              syncing: false,
              children: [
                bookmark("direct"),
                {
                  id: "folder",
                  title: "Graphics / Assets",
                  syncing: false,
                  children: [bookmark("nested")],
                },
                {
                  id: "made-by-user",
                  title: "Bookmarks Toolbar",
                  syncing: false,
                  children: [bookmark("named")],
                },
              ],
            },
            {
              id: "mobile______",
              title: "Mobile Bookmarks",
              syncing: false,
              children: [bookmark("mobile")],
            },
          ],
        },
      ],
      "toolbar_____",
      []
    );
    const plan = planFolders("Unorganized", snapshot.bookmarks);
    expect(plan.steps.map(({ name }) => name)).toEqual([
      "Unorganized",
      "Graphics / Assets",
      "Bookmarks Toolbar",
    ]);
    expect(plan.destinations).toEqual([0, 1, 2, 0]);
    expect(collectionPath("Unorganized", snapshot.bookmarks[3].folders)).toBe(
      "Unorganized"
    );
  });

  it("rejects paths that would merge distinct folders after dropping browser roots", () => {
    expect(() =>
      planFolders("Unorganized", [
        { folders: [{ name: "Games", id: "toolbar-games" }] },
        { folders: [{ name: " Games ", id: "mobile-games" }] },
      ])
    ).toThrow("Different bookmark folders would both map");
  });
});
