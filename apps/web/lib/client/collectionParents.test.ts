import { describe, expect, it } from "vitest";
import collectionParents from "./collectionParents";

const byId = (
  collections: { id: number; name: string; parentId: number | null }[]
) => new Map(collections.map((c) => [c.id, c]));

const names = (collections: { name: string }[]) =>
  collections.map((c) => c.name);

describe("collectionParents", () => {
  const collections = byId([
    { id: 3, name: "Tips", parentId: 2 },
    { id: 1, name: "Programming", parentId: null },
    { id: 2, name: "Python", parentId: 1 },
    // Shared with the user from inside someone else's collection 99
    { id: 4, name: "Shared", parentId: 99 },
    { id: 5, name: "Below shared", parentId: 4 },
  ]);

  it("lists every collection above, top level first", () => {
    expect(names(collectionParents(collections, 3))).toEqual([
      "Programming",
      "Python",
    ]);
  });

  it("has nothing above a top-level collection or an unknown one", () => {
    expect(collectionParents(collections, 1)).toEqual([]);
    expect(collectionParents(collections, 42)).toEqual([]);
  });

  it("stops at a parent the user can't see", () => {
    expect(collectionParents(collections, 4)).toEqual([]);
    expect(names(collectionParents(collections, 5))).toEqual(["Shared"]);
  });

  it("stops before a parent cycle comes back round", () => {
    const cycle = byId([
      { id: 1, name: "A", parentId: 3 },
      { id: 2, name: "B", parentId: 1 },
      { id: 3, name: "C", parentId: 2 },
      { id: 4, name: "Self", parentId: 4 },
    ]);

    expect(names(collectionParents(cycle, 1))).toEqual(["B", "C"]);
    expect(collectionParents(cycle, 4)).toEqual([]);
  });
});
