import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Sort } from "@linkwarden/types/global";

// Runs against a real database (DATABASE_URL), through the same controllers the
// collection and dashboard routes call

let prisma: typeof import("@linkwarden/prisma").prisma;
let updateCollection: typeof import("../collections/collectionId/updateCollectionById").default;
let getDashboardData: typeof import("./getDashboardData").default;
let getDashboardDataV2: typeof import("./getDashboardDataV2").default;

const createdUserIds: number[] = [];

const createUser = async (label: string) => {
  const unique = `${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
  const user = await prisma.user.create({
    data: {
      username: `${label}-${unique}`,
      email: `${label}-${unique}@lab.test`,
      dashboardSections: {
        create: [
          { type: "RECENT_LINKS", order: 0 },
          { type: "PINNED_LINKS", order: 1 },
        ],
      },
    },
  });
  createdUserIds.push(user.id);
  return user;
};

const createCollection = (ownerId: number, parentId?: number) =>
  prisma.collection.create({ data: { name: "collection", ownerId, parentId } });

const addLink = (collectionId: number, userId: number, pinned = false) =>
  prisma.link.create({
    data: {
      name: "link",
      url: "http://localhost/hide-from-dashboard",
      collectionId,
      createdById: userId,
      collectionOrder: 0,
      pinnedBy: pinned ? { connect: { id: userId } } : undefined,
    },
  });

const update = async (
  userId: number,
  id: number,
  data: { hideFromDashboard?: boolean; memberId?: number }
) => {
  const { memberId, ...rest } = data;
  const { status } = await updateCollection(userId, id, {
    id,
    name: "collection",
    members: memberId
      ? [
          {
            userId: memberId,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
          },
        ]
      : [],
    ...rest,
  });
  expect(status).toBe(200);
};

const v1Ids = async (userId: number) =>
  (await getDashboardData(userId, { sort: Sort.DateNewestFirst })).response.map(
    (link: { id: number }) => link.id
  );

const v2 = async (userId: number) => {
  const { data } = await getDashboardDataV2(userId);
  return {
    ids: data.links.map((link: { id: number }) => link.id),
    collectionLinks: data.collectionLinks,
    numberOfPinnedLinks: data.numberOfPinnedLinks,
  };
};

describe.skipIf(!process.env.DATABASE_URL)(
  "hiding a collection from the dashboard with a real database",
  () => {
    beforeAll(async () => {
      vi.stubEnv("NODE_ENV", "test");
      prisma = (await import("@linkwarden/prisma")).prisma;
      updateCollection = (
        await import("../collections/collectionId/updateCollectionById")
      ).default;
      getDashboardData = (await import("./getDashboardData")).default;
      getDashboardDataV2 = (await import("./getDashboardDataV2")).default;
    });

    afterAll(async () => {
      vi.unstubAllEnvs();
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      await prisma.$disconnect();
    });

    it("leaves its links out of the recent and pinned links until it's shown again", async () => {
      const owner = await createUser("hide");
      const shown = await createCollection(owner.id);
      const hidden = await createCollection(owner.id);
      const visible = await addLink(shown.id, owner.id);
      const recent = await addLink(hidden.id, owner.id);
      const pinned = await addLink(hidden.id, owner.id, true);
      const all = [pinned.id, recent.id, visible.id];

      expect(await v1Ids(owner.id)).toEqual(all);
      expect((await v2(owner.id)).ids).toEqual(all);

      await update(owner.id, hidden.id, { hideFromDashboard: true });

      expect(await v1Ids(owner.id)).toEqual([visible.id]);
      const dashboard = await v2(owner.id);
      expect(dashboard.ids).toEqual([visible.id]);
      // The stat still matches the pinned links page, which lists every pin
      expect(dashboard.numberOfPinnedLinks).toBe(1);

      await update(owner.id, hidden.id, { hideFromDashboard: false });

      expect(await v1Ids(owner.id)).toEqual(all);
      expect((await v2(owner.id)).ids).toEqual(all);
    });

    it("stays hidden after an update that doesn't mention it", async () => {
      const owner = await createUser("omit");
      const hidden = await createCollection(owner.id);
      await addLink(hidden.id, owner.id);

      await update(owner.id, hidden.id, { hideFromDashboard: true });
      await update(owner.id, hidden.id, {});

      expect((await v2(owner.id)).ids).toEqual([]);
    });

    it("still shows the collection's own section when the user added one", async () => {
      const owner = await createUser("section");
      const hidden = await createCollection(owner.id);
      const link = await addLink(hidden.id, owner.id);
      await prisma.dashboardSection.create({
        data: {
          userId: owner.id,
          type: "COLLECTION",
          collectionId: hidden.id,
          order: 2,
        },
      });

      await update(owner.id, hidden.id, { hideFromDashboard: true });

      const dashboard = await v2(owner.id);
      expect(dashboard.ids).toEqual([]);
      expect(
        dashboard.collectionLinks?.[hidden.id].map((l: { id: number }) => l.id)
      ).toEqual([link.id]);
    });

    it("doesn't change the dashboard of the collection's members", async () => {
      const owner = await createUser("owner");
      const member = await createUser("member");
      const shared = await createCollection(owner.id);
      const link = await addLink(shared.id, owner.id);

      await update(owner.id, shared.id, {
        hideFromDashboard: true,
        memberId: member.id,
      });

      expect((await v2(owner.id)).ids).toEqual([]);
      expect(await v1Ids(member.id)).toEqual([link.id]);
      expect((await v2(member.id)).ids).toEqual([link.id]);
    });

    it("doesn't hide its sub-collections", async () => {
      const owner = await createUser("nested");
      const parent = await createCollection(owner.id);
      const child = await createCollection(owner.id, parent.id);
      await addLink(parent.id, owner.id);
      const link = await addLink(child.id, owner.id);

      await update(owner.id, parent.id, { hideFromDashboard: true });

      expect((await v2(owner.id)).ids).toEqual([link.id]);
    });
  }
);
