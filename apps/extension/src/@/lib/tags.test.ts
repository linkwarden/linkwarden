import { describe, expect, it } from "vitest";
import { parseTagNames } from "./tags.ts";

describe("parseTagNames", () => {
  it("returns a single tag unchanged", () => {
    expect(parseTagNames("typescript")).toEqual(["typescript"]);
  });

  it("splits comma separated tags", () => {
    expect(parseTagNames("tag1, tag2")).toEqual(["tag1", "tag2"]);
  });

  it("trims whitespace and ignores empty entries", () => {
    expect(parseTagNames("  reading ,,  notes , ")).toEqual([
      "reading",
      "notes",
    ]);
  });

  it("keeps the first occurrence of a duplicate", () => {
    expect(parseTagNames("api, API, api")).toEqual(["api", "API"]);
  });

  it("returns nothing for blank input", () => {
    expect(parseTagNames("")).toEqual([]);
    expect(parseTagNames("   ,  ")).toEqual([]);
  });
});
