import { describe, expect, it } from "vitest";
import { getLocaleDirection, mirrorSide } from "./direction";

describe("getLocaleDirection", () => {
  it("returns rtl for Arabic, with or without a region", () => {
    expect(getLocaleDirection("ar")).toBe("rtl");
    expect(getLocaleDirection("ar-EG")).toBe("rtl");
  });

  it("returns ltr for other locales and missing values", () => {
    expect(getLocaleDirection("en")).toBe("ltr");
    expect(getLocaleDirection("zh-TW")).toBe("ltr");
    expect(getLocaleDirection(undefined)).toBe("ltr");
    expect(getLocaleDirection("")).toBe("ltr");
  });
});

describe("mirrorSide", () => {
  it("swaps left and right in rtl", () => {
    expect(mirrorSide("left", "rtl")).toBe("right");
    expect(mirrorSide("right", "rtl")).toBe("left");
  });

  it("leaves top, bottom and undefined alone in rtl", () => {
    expect(mirrorSide("top", "rtl")).toBe("top");
    expect(mirrorSide("bottom", "rtl")).toBe("bottom");
    expect(mirrorSide(undefined, "rtl")).toBeUndefined();
  });

  it("changes nothing in ltr", () => {
    expect(mirrorSide("left", "ltr")).toBe("left");
    expect(mirrorSide("right", "ltr")).toBe("right");
  });
});
