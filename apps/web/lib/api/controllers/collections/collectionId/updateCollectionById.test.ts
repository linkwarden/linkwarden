import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@linkwarden/prisma";
import getPermission from "@/lib/api/getPermission";
import { UpdateCollectionSchema } from "@linkwarden/lib/schemaValidation";
import updateCollection from "./updateCollectionById";

// Unit tests for updateCollectionById with Prisma and the permission layer
// mocked: what matters here is which membership writes an update makes, not
// the database itself (the real-database walks live in
// ../collectionParents.integration.test.ts).

vi.mock("@linkwarden/prisma", () => ({
  prisma: {
    $transaction: vi.fn(),
    collection: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
    usersAndCollections: {
      deleteMany: vi.fn(),
      createMany: vi.fn(),
    },
    link: {
      updateMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/api/getPermission", () => ({
  default: vi.fn(),
}));

vi.mock("@/lib/api/getCollectionAncestorIds", () => ({
  default: vi.fn(async () => new Set<number>()),
}));

const OWNER_ID = 1;
const MEMBER_ID = 2;

const admin = { canCreate: true, canUpdate: true, canDelete: true };

const updateData = () =>
  vi.mocked(prisma.collection.update).mock.calls[0][0].data as any;

describe("updateCollectionById members handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(getPermission).mockResolvedValue({
      id: 10,
      ownerId: OWNER_ID,
      parentId: null,
    } as any);

    vi.mocked(prisma.$transaction).mockImplementation((async (cb: any) =>
      cb({})) as any);
    vi.mocked(prisma.collection.update).mockResolvedValue({
      id: 10,
      name: "renamed",
      links: [],
      members: [],
    } as any);
    vi.mocked(prisma.collection.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.usersAndCollections.deleteMany).mockResolvedValue({
      count: 0,
    } as any);
    vi.mocked(prisma.usersAndCollections.createMany).mockResolvedValue({
      count: 0,
    } as any);
    vi.mocked(prisma.link.updateMany).mockResolvedValue({ count: 0 } as any);
  });

  it("accepts an update body without members", () => {
    const parsed = UpdateCollectionSchema.safeParse({
      id: 10,
      name: "renamed",
      description: "details changed while someone else was sharing",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.members).toBeUndefined();
  });

  it("keeps the members untouched when members is not sent", async () => {
    const result = await updateCollection(OWNER_ID, 10, {
      id: 10,
      name: "renamed",
      description: "details changed while someone else was sharing",
    } as any);

    expect(result.status).toBe(200);
    expect(prisma.usersAndCollections.deleteMany).not.toHaveBeenCalled();
    expect(prisma.usersAndCollections.createMany).not.toHaveBeenCalled();
    expect(updateData()).not.toHaveProperty("members");
    expect(updateData().name).toBe("renamed");
    expect(updateData().description).toBe(
      "details changed while someone else was sharing"
    );
  });

  it("does not propagate anything to sub-collections when members is not sent", async () => {
    const result = await updateCollection(OWNER_ID, 10, {
      id: 10,
      name: "renamed",
      propagateToSubcollections: true,
    } as any);

    expect(result.status).toBe(200);
    expect(prisma.collection.findMany).not.toHaveBeenCalled();
    expect(prisma.usersAndCollections.deleteMany).not.toHaveBeenCalled();
    expect(prisma.usersAndCollections.createMany).not.toHaveBeenCalled();
  });

  it("replaces the members when an empty members list is sent", async () => {
    const result = await updateCollection(OWNER_ID, 10, {
      id: 10,
      name: "renamed",
      members: [],
    });

    expect(result.status).toBe(200);
    expect(prisma.usersAndCollections.deleteMany).toHaveBeenCalledTimes(1);
    expect(updateData().members.create).toEqual([]);
  });

  it("replaces the members with the sent list, minus the owner and duplicates", async () => {
    const result = await updateCollection(OWNER_ID, 10, {
      id: 10,
      name: "renamed",
      members: [
        { userId: MEMBER_ID, ...admin },
        { userId: OWNER_ID, ...admin },
        {
          userId: MEMBER_ID,
          canCreate: false,
          canUpdate: false,
          canDelete: false,
        },
      ],
    });

    expect(result.status).toBe(200);
    expect(prisma.usersAndCollections.deleteMany).toHaveBeenCalledTimes(1);
    expect(updateData().members.create).toEqual([
      {
        user: { connect: { id: MEMBER_ID } },
        canCreate: true,
        canUpdate: true,
        canDelete: true,
      },
    ]);
  });
});
