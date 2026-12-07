import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startIndexing } from "./linkIndexing";
import getLinkBatch from "../lib/getLinkBatch";
import { prisma } from "@linkwarden/prisma";
import { meiliClient } from "@linkwarden/lib/meilisearchClient";
import { delay } from "@linkwarden/lib/utils";
import { MEILI_INDEX_VERSION } from "@linkwarden/lib/constants";

const { linksIndex } = vi.hoisted(() => ({
  linksIndex: {
    updateFilterableAttributes: vi.fn(),
    updateSortableAttributes: vi.fn(),
    updateRankingRules: vi.fn(),
    addDocuments: vi.fn(),
    waitForTask: vi.fn(),
  },
}));

vi.mock("@linkwarden/lib/meilisearchClient", () => ({
  meiliClient: {
    getIndex: vi.fn().mockResolvedValue({ primaryKey: "id" }),
    createIndex: vi.fn(),
    updateIndex: vi.fn(),
    index: vi.fn(() => linksIndex),
  },
}));

vi.mock("@linkwarden/prisma", () => ({
  prisma: {
    link: {
      updateMany: vi.fn(),
      count: vi.fn(),
    },
  },
}));

vi.mock("@linkwarden/lib/utils", () => ({
  delay: vi.fn(),
}));

vi.mock("../lib/getLinkBatch", () => ({
  default: vi.fn(),
}));

const owner = {
  id: 1,
  uuid: "6f1c1f0e-6b0e-4d55-9a57-3f0f3f6b3a10",
  name: "Alice",
  username: "alice",
  email: "alice@example.com",
  emailVerified: new Date("2026-01-01T00:00:00.000Z"),
  unverifiedNewEmail: "alice.new@example.com",
  password: "$2b$10$hLCy7VhcRv5OXc2sDMXe1.1fXYYWOSaHAz5CHsasgtBcVMGyo3BCS",
  image: "uploads/avatar/1.jpg",
};

// Shapes the owner like Prisma would for `true`, `{ select }` or `{ omit }`.
const ownerFromInclude = (ownerInclude: any) => {
  if (ownerInclude === true) return owner;

  if (ownerInclude.select)
    return Object.fromEntries(
      Object.keys(ownerInclude.select).map((key) => [key, (owner as any)[key]])
    );

  return Object.fromEntries(
    Object.entries(owner).filter(([key]) => !ownerInclude.omit?.[key])
  );
};

// Returns what Prisma would for the include the worker asks for, so the
// owner's record only shows up when the query requests it.
const linkBatchFromInclude = async (params: any) => {
  const collectionInclude = params.include?.collection?.include ?? {};
  const ownerInclude = collectionInclude.owner;

  return [
    {
      id: 10,
      name: "Example",
      url: "https://example.com",
      description: "",
      textContent: "Example page text",
      collectionId: 5,
      createdAt: new Date("2026-02-01T00:00:00.000Z"),
      collection: {
        id: 5,
        name: "Reading",
        ownerId: owner.id,
        isPublic: true,
        ...(ownerInclude ? { owner: ownerFromInclude(ownerInclude) } : {}),
        members: [{ userId: 2 }],
      },
      tags: [{ name: "news" }],
      pinnedBy: [{ id: 2 }],
    },
  ];
};

class StopIndexing extends Error {}

// startIndexing loops forever, so stop it at the first delay after a batch.
const runOneBatch = () =>
  expect(startIndexing()).rejects.toBeInstanceOf(StopIndexing);

const indexedDocs = () =>
  linksIndex.addDocuments.mock.calls.flatMap(([docs]) => docs);

describe("startIndexing", () => {
  beforeEach(() => {
    linksIndex.updateFilterableAttributes.mockResolvedValue({ taskUid: 1 });
    linksIndex.updateSortableAttributes.mockResolvedValue({ taskUid: 2 });
    linksIndex.updateRankingRules.mockResolvedValue({ taskUid: 4 });
    linksIndex.addDocuments.mockResolvedValue({ taskUid: 3 });
    linksIndex.waitForTask.mockResolvedValue({ status: "succeeded" });
    vi.mocked(getLinkBatch).mockImplementation(linkBatchFromInclude as any);
    vi.mocked(prisma.link.count).mockResolvedValue(0);
    vi.mocked(delay).mockRejectedValue(new StopIndexing());
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const meiliError = (code: string) =>
    Object.assign(new Error(code), { cause: { code } });

  const resetsIndexVersion = () =>
    vi
      .mocked(prisma.link.updateMany)
      .mock.calls.some(([args]) => args?.data?.indexVersion === null);

  it("indexes every link again when the links index is missing", async () => {
    vi.mocked(meiliClient!.getIndex).mockRejectedValueOnce(
      meiliError("index_not_found")
    );
    vi.mocked(prisma.link.updateMany).mockResolvedValueOnce({ count: 3 });
    await runOneBatch();
    expect(prisma.link.updateMany).toHaveBeenCalledWith({
      where: { indexVersion: { not: null } },
      data: { indexVersion: null },
    });
    expect(meiliClient!.createIndex).toHaveBeenCalledWith("links", {
      primaryKey: "id",
    });
  });

  it("indexes every link again when Meilisearch made the index itself", async () => {
    vi.mocked(meiliClient!.getIndex).mockResolvedValueOnce({
      primaryKey: null,
    } as any);
    vi.mocked(prisma.link.updateMany).mockResolvedValueOnce({ count: 3 });
    await runOneBatch();
    expect(resetsIndexVersion()).toBe(true);
    expect(meiliClient!.createIndex).not.toHaveBeenCalled();
    expect(meiliClient!.updateIndex).toHaveBeenCalledWith("links", {
      primaryKey: "id",
    });
  });

  it("doesn't set up the index when marking links fails", async () => {
    vi.mocked(meiliClient!.getIndex).mockRejectedValueOnce(
      meiliError("index_not_found")
    );
    vi.mocked(prisma.link.updateMany).mockRejectedValueOnce(
      new Error("database unavailable")
    );
    await expect(startIndexing()).rejects.toThrow("database unavailable");
    expect(meiliClient!.createIndex).not.toHaveBeenCalled();
  });

  it("leaves links alone when Meilisearch fails for another reason", async () => {
    vi.mocked(meiliClient!.getIndex).mockRejectedValueOnce(
      meiliError("invalid_api_key")
    );
    await runOneBatch();
    expect(resetsIndexVersion()).toBe(false);
  });

  it("leaves links alone when the links index exists", async () => {
    await runOneBatch();
    expect(resetsIndexVersion()).toBe(false);
    expect(meiliClient!.createIndex).not.toHaveBeenCalled();
    expect(meiliClient!.updateIndex).not.toHaveBeenCalled();
  });

  it("does not send the collection owner's password hash to Meilisearch", async () => {
    await runOneBatch();

    const docs = indexedDocs();
    expect(docs).toHaveLength(1);
    expect(docs[0].collection.owner?.password).toBeUndefined();
    expect(JSON.stringify(docs)).not.toContain(owner.password);
  });

  it("keeps the rest of the collection owner's record for future deep search", async () => {
    await runOneBatch();

    expect(indexedDocs()[0].collection.owner).toMatchObject({
      id: owner.id,
      name: owner.name,
      username: owner.username,
    });
  });

  it("keeps the fields search filters rely on", async () => {
    await runOneBatch();

    expect(indexedDocs()[0]).toMatchObject({
      id: 10,
      collectionOwnerId: owner.id,
      collectionMemberIds: [2],
      collectionIsPublic: true,
      collectionName: "Reading",
      tags: ["news"],
      pinnedBy: [2],
      creationTimestamp: Date.parse("2026-02-01T00:00:00.000Z") / 1000,
    });
  });

  it("marks indexed links with the current index version", async () => {
    await runOneBatch();

    expect(indexedDocs()[0].indexVersion).toBe(MEILI_INDEX_VERSION);
    expect(prisma.link.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [10] } },
      data: { indexVersion: MEILI_INDEX_VERSION },
    });
  });

  it("picks up links indexed with an older version", async () => {
    await runOneBatch();

    const { where } = vi.mocked(getLinkBatch).mock.calls[0][0] as any;
    expect(where.AND[0].OR).toEqual([
      { indexVersion: { not: MEILI_INDEX_VERSION } },
      { indexVersion: null },
    ]);
  });

  it("logs how many links it indexed and how many are left", async () => {
    vi.mocked(prisma.link.count).mockResolvedValue(7);

    await runOneBatch();

    expect(console.log).toHaveBeenCalledWith(
      expect.anything(),
      "Indexed 1 link, 7 left."
    );
  });

  it("logs nothing and counts nothing when there are no links to index", async () => {
    vi.mocked(getLinkBatch).mockResolvedValue([]);

    await runOneBatch();

    expect(prisma.link.count).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("left")
    );
  });

  it("picks up everyone's links when there's no billing", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "");

    await runOneBatch();

    const { where } = vi.mocked(getLinkBatch).mock.calls[0][0] as any;
    expect(where.AND[1]).toEqual({});
  });

  it("only picks up links by subscribers and users on trial when there's billing", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
    vi.stubEnv("NEXT_PUBLIC_REQUIRE_CC", "");
    vi.stubEnv("NEXT_PUBLIC_TRIAL_PERIOD_DAYS", "7");
    const before = Date.now();

    await runOneBatch();

    const { where } = vi.mocked(getLinkBatch).mock.calls[0][0] as any;
    const [subscriber, seatHolder, onTrial] = where.AND[1].createdBy.OR;
    expect(subscriber).toEqual({ subscriptions: { is: { active: true } } });
    expect(seatHolder).toEqual({
      parentSubscription: { is: { active: true } },
    });
    const trialStart = onTrial.createdAt.gte.getTime();
    expect(trialStart).toBeGreaterThanOrEqual(before - 7 * 86400000);
    expect(trialStart).toBeLessThanOrEqual(Date.now() - 7 * 86400000);
  });

  it("leaves users on trial out when a card is required up front", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
    vi.stubEnv("NEXT_PUBLIC_REQUIRE_CC", "true");

    await runOneBatch();

    const { where } = vi.mocked(getLinkBatch).mock.calls[0][0] as any;
    expect(where.AND[1].createdBy.OR).toEqual([
      { subscriptions: { is: { active: true } } },
      { parentSubscription: { is: { active: true } } },
    ]);
  });

  it("counts only the links it's going to index as left", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
    vi.stubEnv("NEXT_PUBLIC_REQUIRE_CC", "");

    await runOneBatch();

    const { where } = vi.mocked(getLinkBatch).mock.calls[0][0] as any;
    expect(where.AND[1].createdBy).toBeDefined();
    expect(prisma.link.count).toHaveBeenCalledWith({ where });
  });

  it("still counts links indexed with an older version as left", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "");

    await runOneBatch();

    const { where } = vi.mocked(prisma.link.count).mock.calls[0][0] as any;
    expect(JSON.stringify(where)).toContain(
      JSON.stringify([
        { indexVersion: { not: MEILI_INDEX_VERSION } },
        { indexVersion: null },
      ])
    );
  });

  it("logs zero indexed links when Meilisearch rejects the documents", async () => {
    vi.mocked(prisma.link.count).mockResolvedValue(1);
    linksIndex.waitForTask.mockImplementation(async (taskUid: number) =>
      taskUid === 3
        ? { status: "failed", error: { message: "payload too large" } }
        : { status: "succeeded" }
    );

    await runOneBatch();

    expect(console.log).toHaveBeenCalledWith(
      expect.anything(),
      "Indexed 0 links, 1 left."
    );
  });

  it("does not mark links as indexed when Meilisearch rejects the documents", async () => {
    linksIndex.waitForTask.mockImplementation(async (taskUid: number) =>
      taskUid === 3
        ? { status: "failed", error: { message: "payload too large" } }
        : { status: "succeeded" }
    );

    await runOneBatch();

    expect(linksIndex.addDocuments).toHaveBeenCalledTimes(1);
    expect(prisma.link.updateMany).not.toHaveBeenCalled();
  });

  it("lets search scope results to a collection", async () => {
    await runOneBatch();

    expect(linksIndex.updateFilterableAttributes).toHaveBeenCalledWith(
      expect.arrayContaining(["collectionId"])
    );
    expect(indexedDocs()[0].collectionId).toBe(5);
  });

  it("ranks which field matched ahead of how close the words are", async () => {
    await runOneBatch();

    expect(linksIndex.updateRankingRules).toHaveBeenCalledWith([
      "words",
      "typo",
      "attribute",
      "proximity",
      "sort",
      "exactness",
    ]);
    expect(linksIndex.waitForTask).toHaveBeenCalledWith(4, expect.anything());
  });

  it("still indexes when Meilisearch rejects a settings change", async () => {
    linksIndex.waitForTask.mockImplementation(async (taskUid: number) => {
      if (taskUid === 4) throw new Error("ranking rules task failed");
      return { status: "succeeded" };
    });

    await runOneBatch();

    expect(indexedDocs()).toHaveLength(1);
    expect(prisma.link.updateMany).toHaveBeenCalled();
  });
});
