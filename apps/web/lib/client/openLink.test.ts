import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import openLink from "./openLink";

const link = (data: Record<string, unknown>) =>
  ({
    id: 7,
    url: null,
    type: "url",
    image: null,
    pdf: null,
    readable: null,
    monolith: null,
    preview: null,
    createdById: 1,
    ...data,
  }) as any;

const uploadedPdf = link({ type: "pdf", pdf: "archives/1/7.pdf" });
const uploadedPng = link({ type: "image", image: "archives/1/7.png" });
const uploadedJpeg = link({ type: "image", image: "archives/1/7.jpeg" });
const uploadedHtml = link({ type: "monolith", monolith: "archives/1/7.html" });
const webpage = link({
  url: "https://example.com/a",
  pdf: "archives/1/7.pdf",
  readable: "archives/1/7_readability.json",
  monolith: "archives/1/7.html",
  image: "archives/1/7.png",
});

// Someone who isn't signed in: useUser gives its placeholder
const anonymous = {};

const open = vi.fn();
const openModal = vi.fn();
const openScriptWarning = vi.fn();

beforeEach(() => {
  vi.stubGlobal("window", { open });
});

afterEach(() => {
  vi.unstubAllGlobals();
  open.mockReset();
  openModal.mockReset();
  openScriptWarning.mockReset();
});

const click = (l: any, user: any, isPublicRoute: boolean) =>
  openLink(l, user, openModal, openScriptWarning, isPublicRoute);

describe("openLink on a public page", () => {
  it("opens uploaded files in the public viewer for someone not signed in", () => {
    click(uploadedPdf, anonymous, true);
    click(uploadedPng, anonymous, true);
    click(uploadedJpeg, anonymous, true);
    click(uploadedHtml, anonymous, true);

    expect(open.mock.calls).toEqual([
      ["/public/preserved/7?format=2", "_blank"],
      ["/public/preserved/7?format=0", "_blank"],
      ["/public/preserved/7?format=1", "_blank"],
      ["/public/preserved/7?format=4", "_blank"],
    ]);
  });

  it("opens a webpage at its address for someone not signed in", () => {
    click(webpage, anonymous, true);

    expect(open).toHaveBeenCalledExactlyOnceWith(
      "https://example.com/a",
      "_blank"
    );
  });

  it("follows a signed-in visitor's own preference, in the public viewer", () => {
    for (const [linksRouteTo, format] of [
      ["PDF", 2],
      ["READABLE", 3],
      ["MONOLITH", 4],
      ["SCREENSHOT", 0],
    ] as const) {
      open.mockReset();
      click(webpage, { id: 2, linksRouteTo }, true);
      expect(open).toHaveBeenCalledExactlyOnceWith(
        `/public/preserved/7?format=${format}`,
        "_blank"
      );
    }
  });

  it("opens the details instead when that's the visitor's preference", () => {
    click(uploadedPdf, { id: 2, linksRouteTo: "DETAILS" }, true);

    expect(openModal).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });

  it("still warns before opening a script address", () => {
    const script = link({ url: "javascript:alert(1)", createdById: 1 });

    click(script, anonymous, true);
    // So does a signed-in visitor who didn't save it
    click(script, { id: 2, linksRouteTo: "ORIGINAL" }, true);

    expect(openScriptWarning).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("openLink on a signed-in page", () => {
  it("opens uploaded files in the signed-in viewer", () => {
    click(uploadedPdf, { id: 1, linksRouteTo: "ORIGINAL" }, false);
    click(uploadedHtml, { id: 1, linksRouteTo: "ORIGINAL" }, false);
    click(uploadedPng, { id: 1, linksRouteTo: "ORIGINAL" }, false);

    expect(open.mock.calls).toEqual([
      ["/preserved/7?format=2", "_blank"],
      ["/preserved/7?format=4", "_blank"],
      ["/preserved/7?format=0", "_blank"],
    ]);
  });

  it("opens the format the user prefers in the signed-in viewer", () => {
    click(webpage, { id: 1, linksRouteTo: "PDF" }, false);

    expect(open).toHaveBeenCalledExactlyOnceWith(
      "/preserved/7?format=2",
      "_blank"
    );
  });

  it("opens a webpage at its address when the user prefers the original", () => {
    click(webpage, { id: 1, linksRouteTo: "ORIGINAL" }, false);

    expect(open).toHaveBeenCalledExactlyOnceWith(
      "https://example.com/a",
      "_blank"
    );
  });

  it("lets the creator open their own script address without a warning", () => {
    const script = link({ url: "javascript:alert(1)", createdById: 1 });

    click(script, { id: 1, linksRouteTo: "ORIGINAL" }, false);

    expect(openScriptWarning).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledExactlyOnceWith(
      "javascript:alert(1)",
      "_blank"
    );
  });
});
