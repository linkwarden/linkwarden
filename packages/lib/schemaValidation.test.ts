import { describe, expect, it } from "vitest";
import { MergeTagsSchema } from "./schemaValidation";

describe("MergeTagsSchema", () => {
  it("rejects an empty merged tag name", () => {
    expect(
      MergeTagsSchema.safeParse({ tagIds: [1], newTagName: "" }).success
    ).toBe(false);
  });

  it("rejects a whitespace-only merged tag name", () => {
    expect(
      MergeTagsSchema.safeParse({ tagIds: [1], newTagName: "  " }).success
    ).toBe(false);
  });

  it("accepts and trims a non-empty merged tag name", () => {
    const result = MergeTagsSchema.safeParse({
      tagIds: [1, 2],
      newTagName: "  reading  ",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.newTagName).toBe("reading");
    }
  });
});
