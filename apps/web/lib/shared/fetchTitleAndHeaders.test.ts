import { describe, expect, it } from "vitest";
import fetchTitleAndHeaders from "./fetchTitleAndHeaders";

// SingleFile's "compress HTML" option strips the newlines, so the whole page is
// a single line and inline SVG titles sit after the document title.
const compressedPage = `<!DOCTYPE html><html><head><title>BBC News - Breaking news, video and the latest top stories</title></head><body><svg><title>British Broadcasting Corporation</title></svg><svg><title>Double quotation mark</title></svg></body></html>`;

describe("fetchTitleAndHeaders", () => {
  it("reads the document title from compressed HTML, not an inline SVG title", async () => {
    const { title } = await fetchTitleAndHeaders(
      "https://www.bbc.com/news",
      compressedPage
    );

    expect(title).toBe(
      "BBC News - Breaking news, video and the latest top stories"
    );
  });

  it("reads a title tag that has attributes", async () => {
    const { title } = await fetchTitleAndHeaders(
      "https://example.com",
      `<html><head><title lang="en">Example</title></head></html>`
    );

    expect(title).toBe("Example");
  });
});
