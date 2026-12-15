import { afterEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@linkwarden/prisma";
import findDuplicateLink, {
  getDuplicateLinkUrlVariants,
} from "./findDuplicateLink";

vi.mock("@linkwarden/prisma", () => ({
  prisma: {
    link: {
      findFirst: vi.fn(),
    },
  },
}));

describe("findDuplicateLink", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("matches a saved address both with and without a trailing slash", () => {
    expect(
      getDuplicateLinkUrlVariants("https://example.com/article/").sort()
    ).toEqual(
      [
        "https://example.com/article",
        "https://example.com/article/",
        "https://www.example.com/article",
        "https://www.example.com/article/",
      ].sort()
    );
  });

  it("looks up both trailing slash forms so saved Links ending in `/` match", async () => {
    vi.mocked(prisma.link.findFirst).mockResolvedValue({ id: 1 } as any);

    await findDuplicateLink(2, "https://example.com/article/");

    expect(prisma.link.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          { url: "https://www.example.com/article" },
          { url: "https://www.example.com/article/" },
          { url: "https://example.com/article" },
          { url: "https://example.com/article/" },
        ],
        collection: {
          ownerId: 2,
        },
      },
    });
  });

  it("normalizes both `www.` and repeated trailing slashes", () => {
    expect(
      getDuplicateLinkUrlVariants(
        "  https://www.example.com/article///  "
      ).sort()
    ).toEqual(
      [
        "https://example.com/article",
        "https://example.com/article/",
        "https://www.example.com/article",
        "https://www.example.com/article/",
      ].sort()
    );
  });
});
