import { describe, expect, it } from "vitest";
import { getSavedPageTitle, getSavedPageUrl } from "./savedPage";

const singleFile = (url: string) =>
  `<!DOCTYPE html> <html lang="en"><!--
 Page saved with SingleFile
 url: ${url}
 saved date: Tue Dec 08 2026 10:00:00 GMT+0000 (Coordinated Universal Time)
--><head><meta charset="utf-8"><title>Saved page</title></head><body><p>Hi</p></body></html>`;

const chrome = (url: string) =>
  `<!DOCTYPE html>\r\n<!-- saved from url=(${String(url.length).padStart(
    4,
    "0"
  )})${url} -->\r\n<html><head><title>Saved page</title></head><body></body></html>`;

const monolith = (url: string) =>
  `<!-- Saved from ${url} at 2026-12-08T10:00:00Z using monolith v2.8.3 --><html><head><title>Saved page</title></head><body></body></html>`;

describe("getSavedPageUrl", () => {
  it("reads the address SingleFile, Chrome and monolith write into a page", () => {
    const url = "https://example.com/news/article?id=7&lang=en#top";

    expect(getSavedPageUrl(singleFile(url))).toBe(url);
    expect(getSavedPageUrl(chrome(url))).toBe(url);
    expect(getSavedPageUrl(monolith(url))).toBe(url);
  });

  it("stops a SingleFile address where its comment ends", () => {
    expect(
      getSavedPageUrl(
        "<html><!-- Page saved with SingleFile url: https://example.com/a--><head></head></html>"
      )
    ).toBe("https://example.com/a");
  });

  it("finds nothing in a page no tool marked", () => {
    expect(
      getSavedPageUrl(
        '<html><head><link rel="canonical" href="https://example.com/a"><meta property="og:url" content="https://example.com/a"></head><body>https://example.com/a</body></html>'
      )
    ).toBeNull();
    expect(getSavedPageUrl("")).toBeNull();
    expect(getSavedPageUrl("not html at all")).toBeNull();
  });

  it("ignores such a comment inside the page's content", () => {
    const quoted = `<html><head><title>How SingleFile works</title></head><body><pre><!-- Page saved with SingleFile
 url: https://quoted.example/ --></pre><!-- saved from url=(0020)https://quoted.example/ --></body></html>`;

    expect(getSavedPageUrl(quoted)).toBeNull();
  });

  it("only takes web addresses", () => {
    for (const url of [
      "file:///Users/me/page.html",
      "about:blank",
      "javascript:alert(1)",
      "data:text/html,<p>x</p>",
      "chrome://settings",
      "ftp://example.com/a",
      "not-a-url",
    ]) {
      expect(getSavedPageUrl(singleFile(url)), url).toBeNull();
      expect(getSavedPageUrl(chrome(url)), url).toBeNull();
      expect(getSavedPageUrl(monolith(url)), url).toBeNull();
    }
  });

  it("turns down an address over 2048 characters instead of cutting it short", () => {
    const fits = `https://example.com/${"a".repeat(2048 - 20)}`;
    const tooLong = `${fits}b`;

    expect(fits).toHaveLength(2048);
    expect(getSavedPageUrl(singleFile(fits))).toBe(fits);
    expect(getSavedPageUrl(singleFile(tooLong))).toBeNull();
    expect(getSavedPageUrl(chrome(tooLong))).toBeNull();
    expect(getSavedPageUrl(monolith(tooLong))).toBeNull();
  });

  it("only reads the start of a large file, quickly", () => {
    const filler = "<p>" + "x".repeat(100) + "</p>";
    const late = `<html>${filler.repeat(
      2000
    )}<!-- saved from url=(0020)https://late.example/ --><head></head></html>`;

    expect(getSavedPageUrl(late)).toBeNull();

    const hostile = "<!-- Saved from x at ".repeat(200_000);
    const started = Date.now();
    expect(getSavedPageUrl(hostile)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("getSavedPageTitle", () => {
  it("reads the title as written", () => {
    expect(getSavedPageTitle(singleFile("https://example.com/"))).toBe(
      "Saved page"
    );
    expect(
      getSavedPageTitle(
        "<html><head><TITLE lang=en>\n  Fish &amp; Chips \n</TITLE></head></html>"
      )
    ).toBe("Fish &amp; Chips");
  });

  it("gives nothing for a missing or empty title", () => {
    expect(getSavedPageTitle("<html><head></head></html>")).toBeNull();
    expect(getSavedPageTitle("<title>   </title>")).toBeNull();
  });

  it("keeps a long title to 2048 characters", () => {
    expect(
      getSavedPageTitle(`<title>${"t".repeat(5000)}</title>`)
    ).toHaveLength(2048);
  });
});
