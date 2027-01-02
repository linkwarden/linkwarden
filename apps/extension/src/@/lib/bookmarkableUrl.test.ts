import { describe, expect, it } from "vitest";
import { bookmarkableUrl } from "./bookmarkableUrl";

describe("bookmarkableUrl", () => {
  it("keeps HTTP and HTTPS URLs", () => {
    expect(bookmarkableUrl("http://example.com/a")).toBe(
      "http://example.com/a"
    );
    expect(bookmarkableUrl("https://example.com/a?b=1")).toBe(
      "https://example.com/a?b=1"
    );
  });
  it("extracts Reader View articles without changing the stored tab URL", () => {
    expect(
      bookmarkableUrl(
        "about:reader?url=https%3A%2F%2Fexample.com%2Farticle%3Fa%3D1"
      )
    ).toBe("https://example.com/article?a=1");
  });
  it.each([
    undefined,
    "",
    "about:debugging",
    "file:///tmp/page.html",
    "moz-extension://abc/page",
    "data:text/plain,hi",
    "view-source:https://example.com",
    "about:reader?url=file%3A%2F%2F%2Ftmp%2Fa",
    "about:reader?url=not-a-url",
    "https://",
  ])("rejects %s", (url) => {
    expect(bookmarkableUrl(url)).toBeNull();
  });
});
