import { describe, expect, it } from "vitest";
import { ArchivedFormat } from "@linkwarden/types/global";
import getFormatBasedOnPreference from "./getFormatBasedOnPreference";
import getOriginalFormat from "./getOriginalFormat";
import { anyPreservationPending, isPreservationPending } from "./formatStats";
import { PostLinkSchema } from "./schemaValidation";

const preferences = [
  "ORIGINAL",
  "PDF",
  "READABLE",
  "MONOLITH",
  "SCREENSHOT",
  "DETAILS",
] as const;

const link = (data: Record<string, unknown>) =>
  ({
    id: 1,
    url: null,
    type: "url",
    image: null,
    pdf: null,
    readable: null,
    monolith: null,
    preview: null,
    lastPreserved: null,
    ...data,
  }) as any;

const preserved = link({
  url: "https://example.com/a",
  type: "url",
  image: "archives/1/1.png",
  pdf: "archives/1/1.pdf",
  readable: "archives/1/1_readability.json",
  monolith: "archives/1/1.html",
  lastPreserved: new Date(),
});

describe("getFormatBasedOnPreference for existing link types", () => {
  it("opens a preserved webpage in the format the user prefers", () => {
    expect(
      getFormatBasedOnPreference({ link: preserved, preference: "ORIGINAL" })
    ).toBeNull();
    expect(
      getFormatBasedOnPreference({ link: preserved, preference: "PDF" })
    ).toBe(ArchivedFormat.pdf);
    expect(
      getFormatBasedOnPreference({ link: preserved, preference: "READABLE" })
    ).toBe(ArchivedFormat.readability);
    expect(
      getFormatBasedOnPreference({ link: preserved, preference: "MONOLITH" })
    ).toBe(ArchivedFormat.monolith);
    expect(
      getFormatBasedOnPreference({ link: preserved, preference: "SCREENSHOT" })
    ).toBe(ArchivedFormat.png);
    expect(
      getFormatBasedOnPreference({ link: preserved, preference: "DETAILS" })
    ).toBeNull();
  });

  it("falls back to the address when the preferred format is missing or unavailable", () => {
    for (const value of [null, "unavailable"]) {
      const bare = link({
        url: "https://example.com/a",
        image: value,
        pdf: value,
        readable: value,
        monolith: value,
      });

      for (const preference of preferences)
        expect(getFormatBasedOnPreference({ link: bare, preference })).toBe(
          null
        );
    }
  });

  it("always opens an uploaded PDF as the PDF", () => {
    const pdf = link({ type: "pdf", pdf: "archives/1/1.pdf" });

    for (const preference of preferences)
      expect(getFormatBasedOnPreference({ link: pdf, preference })).toBe(
        ArchivedFormat.pdf
      );
  });

  it("opens an uploaded image as the image, keeping its extension", () => {
    const jpeg = link({ type: "image", image: "archives/1/1.jpeg" });
    const png = link({ type: "image", image: "archives/1/1.png" });

    for (const preference of [
      "ORIGINAL",
      "READABLE",
      "MONOLITH",
      "SCREENSHOT",
    ] as const) {
      expect(getFormatBasedOnPreference({ link: jpeg, preference })).toBe(
        ArchivedFormat.jpeg
      );
      expect(getFormatBasedOnPreference({ link: png, preference })).toBe(
        ArchivedFormat.png
      );
    }
  });

  it("doesn't open a URL link's readable view for a non-URL type", () => {
    const pdf = link({
      type: "pdf",
      pdf: "unavailable",
      readable: "archives/1/1_readability.json",
    });

    expect(
      getFormatBasedOnPreference({ link: pdf, preference: "READABLE" })
    ).toBeNull();
  });
});

describe("getOriginalFormat for existing link types", () => {
  it("gives the uploaded file's format", () => {
    expect(getOriginalFormat(link({ type: "pdf" }))).toBe(ArchivedFormat.pdf);
    expect(
      getOriginalFormat(link({ type: "image", image: "archives/1/1.png" }))
    ).toBe(ArchivedFormat.png);
    expect(
      getOriginalFormat(link({ type: "image", image: "archives/1/1.jpeg" }))
    ).toBe(ArchivedFormat.jpeg);
  });

  it("gives nothing for a webpage, which opens at its address", () => {
    expect(getOriginalFormat(preserved)).toBeNull();
    expect(getOriginalFormat(link({ type: "url" }))).toBeNull();
    expect(getOriginalFormat(link({ type: "something-else" }))).toBeNull();
  });
});

describe("isPreservationPending for existing link types", () => {
  it("is pending for a saved address the worker hasn't been to", () => {
    expect(
      isPreservationPending(link({ url: "https://example.com/a" }))
    ).toBeTruthy();
  });

  it("isn't pending once preserved, for optimistic links, or without a link", () => {
    expect(isPreservationPending(preserved)).toBeFalsy();
    expect(
      isPreservationPending(link({ id: -5, url: "https://example.com/a" }))
    ).toBeFalsy();
    expect(isPreservationPending(null)).toBeFalsy();
    expect(isPreservationPending(undefined)).toBeFalsy();
  });

  it("isn't pending for uploaded PDFs and images, which the worker never picks", () => {
    expect(
      isPreservationPending(link({ type: "pdf", pdf: "archives/1/1.pdf" }))
    ).toBeFalsy();
    expect(
      isPreservationPending(link({ type: "image", image: "archives/1/1.png" }))
    ).toBeFalsy();
  });

  it("stops polling a list while an optimistic link is in it", () => {
    expect(
      anyPreservationPending([
        link({ url: "https://example.com/a" }),
        link({ id: -1 }),
      ])
    ).toBeFalsy();
  });
});

describe("PostLinkSchema link types", () => {
  it("takes the existing types and none", () => {
    for (const type of ["url", "pdf", "image", null, undefined])
      expect(PostLinkSchema.safeParse({ type }).success).toBe(true);
  });

  it("refuses types that aren't link types", () => {
    for (const type of [
      "html",
      "readable",
      "preview",
      "MONOLITH",
      "",
      1,
      ["pdf"],
    ])
      expect(PostLinkSchema.safeParse({ type }).success).toBe(false);
  });
});

describe("uploaded HTML files (type monolith)", () => {
  const uploaded = (data: Record<string, unknown> = {}) =>
    link({ type: "monolith", monolith: "archives/1/1.html", ...data });

  it("opens as the file whatever the preference, with no address to fall back to", () => {
    for (const preference of preferences)
      expect(getFormatBasedOnPreference({ link: uploaded(), preference })).toBe(
        ArchivedFormat.monolith
      );
  });

  it("opens the reader view for those who prefer it, once there is one", () => {
    const withReadable = uploaded({
      readable: "archives/1/1_readability.json",
    });

    expect(
      getFormatBasedOnPreference({ link: withReadable, preference: "READABLE" })
    ).toBe(ArchivedFormat.readability);
    for (const preference of preferences.filter((p) => p !== "READABLE"))
      expect(
        getFormatBasedOnPreference({ link: withReadable, preference })
      ).toBe(ArchivedFormat.monolith);

    for (const readable of [null, "unavailable"])
      expect(
        getFormatBasedOnPreference({
          link: uploaded({ readable }),
          preference: "READABLE",
        })
      ).toBe(ArchivedFormat.monolith);
  });

  it("gives nothing when the file is missing, rather than another format", () => {
    for (const monolith of [null, "unavailable"])
      for (const preference of preferences.filter((p) => p !== "READABLE"))
        expect(
          getFormatBasedOnPreference({
            link: uploaded({
              monolith,
              pdf: "archives/1/1.pdf",
              image: "archives/1/1.png",
            }),
            preference,
          })
        ).toBeNull();
  });

  it("has the webpage as its original format", () => {
    expect(getOriginalFormat(uploaded())).toBe(ArchivedFormat.monolith);
  });

  it("is pending until the worker has made its reader view", () => {
    expect(isPreservationPending(uploaded())).toBeTruthy();
    expect(
      isPreservationPending(uploaded({ lastPreserved: new Date() }))
    ).toBeFalsy();
    expect(anyPreservationPending([uploaded()])).toBeTruthy();
  });

  it("isn't pending before its file is uploaded, or for files the worker skips", () => {
    expect(isPreservationPending(uploaded({ monolith: null }))).toBeFalsy();
    expect(
      isPreservationPending(uploaded({ monolith: "unavailable" }))
    ).toBeFalsy();
    expect(isPreservationPending(uploaded({ id: -3 }))).toBeFalsy();
    // A webpage attached to some other kind of link without an address
    expect(
      isPreservationPending(
        link({ type: "pdf", monolith: "archives/1/1.html" })
      )
    ).toBeFalsy();
  });

  it("is a type a new link can have", () => {
    expect(PostLinkSchema.safeParse({ type: "monolith" }).success).toBe(true);
  });
});
