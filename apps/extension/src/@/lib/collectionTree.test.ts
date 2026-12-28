import { describe, expect, it } from "vitest";
import { ancestorIds, buildTree, visibleRows } from "./collectionTree.ts";

const item = (id: number, name: string, parentId: number | null = null) => ({
  id,
  name,
  parentId,
});

// Listed out of order, the way the API returns them.
const collections = [
  item(5, "Spring", 2),
  item(2, "PROGRAMMING"),
  item(7, "Python", 6),
  item(3, "Python", 2),
  item(1, "Articles"),
  item(4, "tips", 3),
  item(6, "Development"),
  // Shared with the user from inside someone else's collection 99.
  item(8, "Shared Python", 99),
];

const names = (rows: { id: number; depth: number }[]) =>
  rows.map((row) => `${"  ".repeat(row.depth)}${row.id}`);

describe("collection tree", () => {
  const tree = buildTree(collections);

  it("puts each collection under its parent, siblings by name", () => {
    expect(names(tree.nodes)).toEqual([
      "1",
      "6",
      "  7",
      "2",
      "  3",
      "    4",
      "  5",
      "8",
    ]);
  });

  it("shows only top level until a branch opens", () => {
    expect(names(visibleRows(tree, new Set(), ""))).toEqual([
      "1",
      "6",
      "2",
      "8",
    ]);
    expect(names(visibleRows(tree, new Set([2]), ""))).toEqual([
      "1",
      "6",
      "2",
      "  3",
      "  5",
      "8",
    ]);
  });

  it("keeps a branch inside a closed one hidden", () => {
    expect(names(visibleRows(tree, new Set([3]), ""))).toEqual([
      "1",
      "6",
      "2",
      "8",
    ]);
  });

  it("shows every match under its parents while searching, open or not", () => {
    expect(names(visibleRows(tree, new Set(), " python"))).toEqual([
      "6",
      "  7",
      "2",
      "  3",
      "8",
    ]);
  });

  it("finds the branch to open for a chosen collection", () => {
    expect(ancestorIds(tree, 4)).toEqual([2, 3]);
    expect(ancestorIds(tree, 8)).toEqual([]);
  });

  it("keeps collections in a parent loop in the list", () => {
    const loop = buildTree([
      item(1, "A", 2),
      item(2, "B", 1),
      item(3, "Self", 3),
    ]);

    expect(names(loop.nodes)).toEqual(["3", "1", "  2"]);
    expect(loop.byId.get(3)?.hasChildren).toBe(false);
  });
});
