import { describe, expect, it } from "vitest";
import { ArchivedFormat } from "@linkwarden/types/global";
import {
  PostLinkSchema,
  PostRssSubscriptionSchema,
  UpdateLinkSchema,
  UploadFileSchema,
} from "./schemaValidation";

const longUrl = `https://example.com/share#${"a".repeat(3676)}`;

describe("long URLs", () => {
  it("accepts a link address over 2048 characters unchanged", () => {
    const parsed = PostLinkSchema.safeParse({ url: longUrl });

    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.url).toBe(longUrl);
  });

  it("accepts a new address for an existing link", () => {
    const parsed = UpdateLinkSchema.safeParse({
      id: 1,
      url: longUrl,
      collection: { id: 2, ownerId: 3 },
      tags: [],
    });

    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.url).toBe(longUrl);
  });

  it("accepts a long address sent with an uploaded file", () => {
    const parsed = UploadFileSchema.safeParse({
      file: [{ size: 10, mimetype: "application/pdf" }],
      url: longUrl,
      format: ArchivedFormat.pdf,
    });

    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.url).toBe(longUrl);
  });

  it("accepts a long RSS feed address", () => {
    const parsed = PostRssSubscriptionSchema.safeParse({
      name: "Feed",
      url: longUrl,
    });

    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.url).toBe(longUrl);
  });
});
