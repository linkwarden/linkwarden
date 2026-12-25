import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiTaggingMethod, type User } from "@linkwarden/prisma/client";
import { prisma } from "@linkwarden/prisma";
import { generateText } from "ai";
import autoTagLink from "./autoTagLink";

vi.mock("@linkwarden/prisma", () => ({
  prisma: {
    link: { findUnique: vi.fn(), update: vi.fn() },
  },
}));
vi.mock("ai", () => ({ generateText: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("OPENAI_API_KEY", "test");
  vi.stubEnv("OPENAI_MODEL", "test");
  vi.mocked(prisma.link.findUnique).mockResolvedValue({
    url: "https://example.com/article",
    metaDescription: "An article",
  } as Awaited<ReturnType<typeof prisma.link.findUnique>>);
});

afterEach(() => vi.unstubAllEnvs());

describe("autoTagLink generated tags", () => {
  it.each([
    [
      ["REST API", "AWS Lambda", "HTML", "PostgreSQL", "AI Agents"],
      ["REST API", "AWS Lambda", "HTML", "PostgreSQL", "AI Agents"],
    ],
    [
      ["web development", "machine learning", "AI", "SQL"],
      ["Web Development", "Machine Learning", "AI", "SQL"],
    ],
  ])("preserves casing requested by the prompt: %j", async (input, expected) => {
    vi.mocked(generateText).mockResolvedValue({
      text: JSON.stringify(input),
    } as Awaited<ReturnType<typeof generateText>>);

    await autoTagLink(
      { id: 7, aiTaggingMethod: AiTaggingMethod.GENERATE } as User,
      12
    );

    expect(prisma.link.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 12 },
      data: {
        tags: {
          connectOrCreate: expected.map((name) => ({
            where: { name_ownerId: { name, ownerId: 7 } },
            create: {
              name,
              owner: { connect: { id: 7 } },
              aiGenerated: true,
            },
          })),
        },
        aiTagged: true,
        indexVersion: null,
      },
    });
  });
});
