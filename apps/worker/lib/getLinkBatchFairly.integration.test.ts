import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { AiTaggingMethod } from "@linkwarden/prisma/client";
import { prisma } from "@linkwarden/prisma";
import { linksToIndexWhere } from "@linkwarden/lib/linksToIndex";
import type * as GetLinkBatchFairly from "./getLinkBatchFairly";

// Runs the batch picker against a real database (DATABASE_URL), to check which
// links the preservation ("links") and AI tagging ("tags") workers get to.

const { scope } = vi.hoisted(() => ({
  // Only these users and links get picked and counted, so other test files'
  // rows stay untouched and don't change the numbers
  scope: { userIds: [] as number[], linkIds: [] as number[] },
}));

vi.mock("@linkwarden/prisma", async (importOriginal) => {
  const real = await importOriginal<typeof import("@linkwarden/prisma")>();

  const scoped = (model: any, method: string, ids: () => number[]) =>
    new Proxy(model, {
      get: (target: any, key) =>
        key === method
          ? (args: any = {}) =>
              target[key]({
                ...args,
                where: { AND: [args.where ?? {}, { id: { in: ids() } }] },
              })
          : target[key],
    });

  const user = scoped(real.prisma.user, "findMany", () => scope.userIds);
  const link = scoped(real.prisma.link, "count", () => scope.linkIds);

  return {
    ...real,
    prisma: new Proxy(real.prisma, {
      get: (target: any, key) =>
        key === "user"
          ? user
          : key === "link"
            ? link
            : typeof target[key] === "function"
              ? target[key].bind(target)
              : target[key],
    }),
  };
});

type Mode = "links" | "tags";

const DAY = 86400000;
const unique = () =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

// The module reads some settings when it loads, so it's loaded again each time
const load = async () => {
  vi.resetModules();
  return (await import(
    "./getLinkBatchFairly.js"
  )) as unknown as typeof GetLinkBatchFairly;
};

const user = async (
  label: string,
  data: {
    createdDaysAgo?: number;
    updatedDaysAgo?: number;
    parentSubscriptionId?: number;
    aiTaggingMethod?: AiTaggingMethod;
    emailVerified?: Date | null;
  } = {}
) => {
  const created = await prisma.user.create({
    data: {
      username: `${label}-${unique()}`,
      email: `${label}-${unique()}@lab.test`,
      createdAt: new Date(Date.now() - (data.createdDaysAgo ?? 30) * DAY),
      ...(data.updatedDaysAgo === undefined
        ? {}
        : { updatedAt: new Date(Date.now() - data.updatedDaysAgo * DAY) }),
      parentSubscriptionId: data.parentSubscriptionId,
      aiTaggingMethod: data.aiTaggingMethod ?? AiTaggingMethod.GENERATE,
      emailVerified:
        data.emailVerified === undefined ? new Date() : data.emailVerified,
    },
  });
  scope.userIds.push(created.id);
  return created;
};

const subscription = (userId: number, active: boolean) =>
  prisma.subscription.create({
    data: {
      active,
      provider: "STRIPE",
      stripeSubscriptionId: `sub_${unique()}`,
      currentPeriodStart: new Date(Date.now() - DAY),
      currentPeriodEnd: new Date(Date.now() + 30 * DAY),
      userId,
    },
  });

const collection = async (ownerId: number) =>
  (
    await prisma.collection.create({
      data: { name: "Batch test", ownerId, createdById: ownerId },
    })
  ).id;

let order = 0;

const link = async (
  createdById: number | null,
  collectionId: number,
  data: {
    url?: string | null;
    type?: string;
    lastPreserved?: Date | null;
    aiTagged?: boolean;
    createdAt?: Date;
  } = {}
) => {
  const created = await prisma.link.create({
    data: {
      ...(data.createdAt ? { createdAt: data.createdAt } : {}),
      url:
        data.url === undefined ? `https://example.com/${unique()}` : data.url,
      type: data.type ?? "url",
      name: "Batch test link",
      collectionId,
      createdById,
      collectionOrder: ++order,
      lastPreserved: data.lastPreserved ?? null,
      aiTagged: data.aiTagged ?? false,
    },
  });
  scope.linkIds.push(created.id);
  return created.id;
};

// Links waiting for the worker running in `mode`
const pending = async (
  mode: Mode,
  count: number,
  createdById: number,
  collectionId: number
) => {
  const ids: number[] = [];
  for (let i = 0; i < count; i++)
    ids.push(
      await link(createdById, collectionId, {
        lastPreserved: mode === "tags" ? new Date() : null,
      })
    );
  return ids;
};

const quietly = async <T>(run: () => Promise<T>) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    return await run();
  } finally {
    log.mockRestore();
  }
};

const pick = async (mode: Mode, maxBatchLinks: number) => {
  const getLinkBatchFairly = (await load()).default;
  return quietly(() => getLinkBatchFairly({ maxBatchLinks, mode }));
};

// Picks batches the way the worker does, marking each batch done, until
// nothing is left. Returns every link it picked.
const pickAll = async (mode: Mode) => {
  const picked: number[] = [];
  for (let pass = 0; pass < 50; pass++) {
    const batch = await pick(mode, 2);
    if (batch.length === 0) return picked.sort((a, b) => a - b);

    picked.push(...batch.map((l) => l.id));
    await prisma.link.updateMany({
      where: { id: { in: batch.map((l) => l.id) } },
      data:
        mode === "tags" ? { aiTagged: true } : { lastPreserved: new Date() },
    });
  }
  throw new Error("The picker never ran out of links");
};

const countLeft = async (mode: Mode) => (await load()).countLinksLeft(mode);

// The picker gets to exactly these links, and the count of links left agrees
// with it before and after
const expectPicks = async (mode: Mode, ids: number[]) => {
  expect(await countLeft(mode)).toBe(ids.length);
  expect(await pickAll(mode)).toEqual([...ids].sort((a, b) => a - b));
  expect(await countLeft(mode)).toBe(0);
};

beforeAll(async () => {
  await import("dotenv/config");

  if (!process.env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL must be set to run integration tests for getLinkBatchFairly."
    );
  }

  await prisma.$connect();
});

beforeEach(() => {
  vi.stubEnv("STRIPE_SECRET_KEY", "");
  vi.stubEnv("NEXT_PUBLIC_EMAIL_PROVIDER", "");
  vi.stubEnv("NEXT_PUBLIC_REQUIRE_CC", "");
  vi.stubEnv("NEXT_PUBLIC_TRIAL_PERIOD_DAYS", "14");
  vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", "");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const linkIds = scope.linkIds.splice(0, scope.linkIds.length);
  await prisma.link.deleteMany({ where: { id: { in: linkIds } } });
  for (const id of scope.userIds.splice(0, scope.userIds.length)) {
    await prisma.user.delete({ where: { id } }).catch(() => {});
  }
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe.sequential("getLinkBatchFairly with a real database", () => {
  describe("without billing", () => {
    it("counts nothing when there's nothing to do", async () => {
      await user("idle");

      expect(await countLeft("links")).toBe(0);
      expect(await countLeft("tags")).toBe(0);
    });

    it("counts each mode's links on their own", async () => {
      const owner = await user("owner");
      const collectionId = await collection(owner.id);
      await pending("links", 3, owner.id, collectionId);
      await pending("tags", 2, owner.id, collectionId);

      expect(await countLeft("links")).toBe(3);
      expect(await countLeft("tags")).toBe(2);
    });

    it("returns nothing for a batch of 0 links", async () => {
      const owner = await user("owner");
      const collectionId = await collection(owner.id);
      await pending("links", 2, owner.id, collectionId);
      await pending("tags", 2, owner.id, collectionId);

      expect(await pick("links", 0)).toEqual([]);
      expect(await pick("tags", 0)).toEqual([]);
    });

    it("picks links that haven't been preserved yet for preservation", async () => {
      const owner = await user("owner");
      const collectionId = await collection(owner.id);
      const unpreserved = await pending("links", 3, owner.id, collectionId);
      const pdf = await link(owner.id, collectionId, { type: "pdf" });
      await link(owner.id, collectionId, { lastPreserved: new Date() });
      await link(owner.id, collectionId, { url: null });
      await link(null, collectionId);

      await expectPicks("links", [...unpreserved, pdf]);
    });

    it("picks preserved web links that haven't been tagged for tagging", async () => {
      const owner = await user("owner");
      const collectionId = await collection(owner.id);
      const toTag = await pending("tags", 3, owner.id, collectionId);
      await link(owner.id, collectionId);
      await link(owner.id, collectionId, {
        type: "pdf",
        lastPreserved: new Date(),
      });
      await link(owner.id, collectionId, {
        type: "image",
        lastPreserved: new Date(),
      });
      await link(owner.id, collectionId, {
        lastPreserved: new Date(),
        aiTagged: true,
      });
      await link(owner.id, collectionId, {
        url: null,
        lastPreserved: new Date(),
      });
      await link(null, collectionId, { lastPreserved: new Date() });

      await expectPicks("tags", toTag);
    });

    it("goes by the collection owner's tagging setting, not who saved the link", async () => {
      const taggingOn = await user("on", {
        aiTaggingMethod: AiTaggingMethod.EXISTING,
      });
      const taggingOff = await user("off", {
        aiTaggingMethod: AiTaggingMethod.DISABLED,
      });
      const onCollection = await collection(taggingOn.id);
      const offCollection = await collection(taggingOff.id);

      const intoOn = await pending("tags", 1, taggingOff.id, onCollection);
      const ownOn = await pending("tags", 1, taggingOn.id, onCollection);
      const intoOff = await pending("tags", 1, taggingOn.id, offCollection);
      const ownOff = await pending("tags", 1, taggingOff.id, offCollection);

      await expectPicks("tags", [...intoOn, ...ownOn]);
      expect(
        await prisma.link.count({
          where: { id: { in: [...intoOff, ...ownOff] }, aiTagged: false },
        })
      ).toBe(2);

      // Preservation doesn't care about tagging
      const unpreserved = await pending(
        "links",
        1,
        taggingOff.id,
        offCollection
      );
      await expectPicks("links", unpreserved);
    });

    it("tags the most recently preserved links first", async () => {
      const owner = await user("owner");
      const collectionId = await collection(owner.id);
      const older = await link(owner.id, collectionId, {
        lastPreserved: new Date(Date.now() - 2 * DAY),
      });
      const newest = await link(owner.id, collectionId, {
        lastPreserved: new Date(),
      });
      const middle = await link(owner.id, collectionId, {
        lastPreserved: new Date(Date.now() - DAY),
      });

      expect((await pick("tags", 1)).map((l) => l.id)).toEqual([newest]);
      expect((await pick("tags", 3)).map((l) => l.id)).toEqual([
        newest,
        middle,
        older,
      ]);
    });

    it.each(["links", "tags"] as const)(
      "spreads a %s batch across users",
      async (mode) => {
        const first = await user("first");
        const second = await user("second");
        const firstIds = await pending(
          mode,
          5,
          first.id,
          await collection(first.id)
        );
        const secondIds = await pending(
          mode,
          5,
          second.id,
          await collection(second.id)
        );

        const batch = await pick(mode, 4);

        expect(batch).toHaveLength(4);
        expect(batch.filter((l) => firstIds.includes(l.id))).toHaveLength(2);
        expect(batch.filter((l) => secondIds.includes(l.id))).toHaveLength(2);
        expect(batch[0].collection.owner.id).toBeDefined();
      }
    );
  });

  describe.each(["links", "tags"] as const)("with billing, %s", (mode) => {
    beforeEach(() => {
      vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
    });

    it("picks links by subscribers and users on trial only", async () => {
      const subscriber = await user("subscriber");
      await subscription(subscriber.id, true);
      const lapsed = await user("lapsed");
      await subscription(lapsed.id, false);
      const never = await user("never");
      const onTrial = await user("trial", { createdDaysAgo: 13 });
      const expired = await user("expired", { createdDaysAgo: 15 });

      const subscriberIds = await pending(
        mode,
        3,
        subscriber.id,
        await collection(subscriber.id)
      );
      await pending(mode, 2, lapsed.id, await collection(lapsed.id));
      await pending(mode, 2, never.id, await collection(never.id));
      const trialIds = await pending(
        mode,
        2,
        onTrial.id,
        await collection(onTrial.id)
      );
      await pending(mode, 2, expired.id, await collection(expired.id));

      await expectPicks(mode, [...subscriberIds, ...trialIds]);
    });

    it("picks links by someone on an active seat only", async () => {
      const admin = await user("admin");
      const seat = await subscription(admin.id, true);
      const member = await user("member", { parentSubscriptionId: seat.id });
      const cancelledAdmin = await user("cancelled-admin");
      const cancelledSeat = await subscription(cancelledAdmin.id, false);
      const leftOver = await user("left-over", {
        parentSubscriptionId: cancelledSeat.id,
      });

      const memberIds = await pending(
        mode,
        2,
        member.id,
        await collection(member.id)
      );
      await pending(mode, 2, leftOver.id, await collection(leftOver.id));

      await expectPicks(mode, memberIds);
    });

    it("skips users on trial when a card is required up front", async () => {
      vi.stubEnv("NEXT_PUBLIC_REQUIRE_CC", "true");
      const onTrial = await user("trial", { createdDaysAgo: 1 });
      await pending(mode, 2, onTrial.id, await collection(onTrial.id));
      const subscriber = await user("subscriber");
      await subscription(subscriber.id, true);
      const subscriberIds = await pending(
        mode,
        1,
        subscriber.id,
        await collection(subscriber.id)
      );

      await expectPicks(mode, subscriberIds);
    });

    it("goes by who saved the link, not who owns the collection", async () => {
      const subscriber = await user("subscriber");
      await subscription(subscriber.id, true);
      const lapsed = await user("lapsed");
      const shared = await collection(subscriber.id);
      const own = await pending(mode, 1, subscriber.id, shared);
      await pending(mode, 2, lapsed.id, shared);

      await expectPicks(mode, own);
    });
  });

  describe.each(["links", "tags"] as const)(
    "with email verification, %s",
    (mode) => {
      beforeEach(() => {
        vi.stubEnv("NEXT_PUBLIC_EMAIL_PROVIDER", "true");
      });

      it("skips links by users who haven't verified their email", async () => {
        const verified = await user("verified");
        const unverified = await user("unverified", { emailVerified: null });
        const verifiedIds = await pending(
          mode,
          2,
          verified.id,
          await collection(verified.id)
        );
        await pending(mode, 2, unverified.id, await collection(unverified.id));

        await expectPicks(mode, verifiedIds);
      });
    }
  );

  describe("from one batch to the next", () => {
    it.each(["links", "tags"] as const)(
      "gives a %s batch to the users picked longest ago first",
      async (mode) => {
        const first = await user("first");
        const second = await user("second");
        const third = await user("third");
        for (const someone of [first, second, third])
          await pending(mode, 3, someone.id, await collection(someone.id));

        const one = await pick(mode, 2);
        expect(one.map((l) => l.createdById)).toEqual([first.id, second.id]);

        const two = await pick(mode, 2);
        expect(two.map((l) => l.createdById)).toEqual([third.id, first.id]);
      }
    );

    it("marks only the users who got links as picked", async () => {
      const busy = await user("busy");
      const idle = await user("idle");
      const done = await user("done");
      await pending("links", 2, busy.id, await collection(busy.id));
      await link(done.id, await collection(done.id), {
        lastPreserved: new Date(),
      });

      const before = Date.now();
      await pick("links", 5);

      const read = (id: number) =>
        prisma.user.findUniqueOrThrow({ where: { id } });
      const picked = (await read(busy.id)).lastPickedAt;
      expect(picked).not.toBeNull();
      expect(Math.abs(picked!.getTime() - before)).toBeLessThan(60000);
      expect((await read(idle.id)).lastPickedAt).toBeNull();
      expect((await read(done.id)).lastPickedAt).toBeNull();
    });

    it("returns nothing and marks nobody when nothing is left", async () => {
      const owner = await user("owner");
      await link(owner.id, await collection(owner.id), {
        lastPreserved: new Date(),
      });

      expect(await pick("links", 5)).toEqual([]);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: owner.id } }))
          .lastPickedAt
      ).toBeNull();
    });
  });

  describe.each(["links", "tags"] as const)(
    "with billing and spare slots, %s",
    (mode) => {
      beforeEach(() => {
        vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
      });

      it("leaves the spare slots empty instead of filling them with unsubscribed users' links", async () => {
        const subscriber = await user("subscriber");
        await subscription(subscriber.id, true);
        const lapsed = await user("lapsed");
        await subscription(lapsed.id, false);
        const never = await user("never");

        const subscriberIds = await pending(
          mode,
          1,
          subscriber.id,
          await collection(subscriber.id)
        );
        await pending(mode, 5, lapsed.id, await collection(lapsed.id));
        await pending(mode, 5, never.id, await collection(never.id));

        const batch = await pick(mode, 10);
        expect(batch.map((l) => l.id)).toEqual(subscriberIds);

        for (const id of [lapsed.id, never.id])
          expect(
            (await prisma.user.findUniqueOrThrow({ where: { id } }))
              .lastPickedAt
          ).toBeNull();
      });
    }
  );

  describe("with PRESERVE_UNSUBSCRIBED_LINKS", () => {
    beforeEach(() => {
      vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
      vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", "true");
    });

    const subscriber = async (label = "subscriber") => {
      const created = await user(label);
      await subscription(created.id, true);
      return created;
    };

    // One of each way of having no subscription or trial
    const unsubscribedUsers = async () => {
      const lapsed = await user("lapsed");
      await subscription(lapsed.id, false);
      const never = await user("never");
      const expired = await user("expired", { createdDaysAgo: 15 });
      const cancelledAdmin = await user("cancelled-admin");
      const cancelledSeat = await subscription(cancelledAdmin.id, false);
      const leftOver = await user("left-over", {
        parentSubscriptionId: cancelledSeat.id,
      });
      return [lapsed, never, expired, leftOver];
    };

    const ids = (batch: { id: number }[]) => batch.map((l) => l.id);

    it("fills the spare slots of a preservation batch with unsubscribed users' links", async () => {
      const paying = await subscriber();
      const [payingLink] = await pending(
        "links",
        1,
        paying.id,
        await collection(paying.id)
      );
      const others = await unsubscribedUsers();
      for (const other of others)
        await pending("links", 2, other.id, await collection(other.id));

      const batch = await pick("links", 5);

      expect(batch).toHaveLength(5);
      expect(batch[0].id).toBe(payingLink);
      expect(
        batch
          .slice(1)
          .map((l) => l.createdById)
          .sort((a, b) => a! - b!)
      ).toEqual(others.map((o) => o.id).sort((a, b) => a - b));
    });

    it("gets to every unsubscribed link, and only once every subscriber's link was picked", async () => {
      const paying = await subscriber();
      const payingCollection = await collection(paying.id);
      const payingLinks = await pending(
        "links",
        3,
        paying.id,
        payingCollection
      );
      const others = await unsubscribedUsers();
      const otherLinks: number[] = [];
      for (const other of others) {
        const otherCollection = await collection(other.id);
        otherLinks.push(
          ...(await pending("links", 2, other.id, otherCollection))
        );
        // Never picked: no URL, already preserved, or saved by nobody
        await link(other.id, otherCollection, { url: null });
        await link(other.id, otherCollection, { lastPreserved: new Date() });
        await link(null, otherCollection);
      }

      // In the order the worker would get them
      const sequence: number[] = [];
      for (let pass = 0; pass < 50; pass++) {
        const batch = await pick("links", 2);
        if (batch.length === 0) break;
        sequence.push(...ids(batch));
        await prisma.link.updateMany({
          where: { id: { in: ids(batch) } },
          data: { lastPreserved: new Date() },
        });
      }

      expect([...sequence].sort((a, b) => a - b)).toEqual(
        [...payingLinks, ...otherLinks].sort((a, b) => a - b)
      );
      expect(sequence.slice(0, 3).sort((a, b) => a - b)).toEqual(
        [...payingLinks].sort((a, b) => a - b)
      );
    });

    it("never gives a subscriber's slot to an unsubscribed user", async () => {
      const first = await subscriber("first");
      const second = await subscriber("second");
      const firstLinks = await pending(
        "links",
        3,
        first.id,
        await collection(first.id)
      );
      const secondLinks = await pending(
        "links",
        3,
        second.id,
        await collection(second.id)
      );
      const [lapsed] = await unsubscribedUsers();
      await pending("links", 5, lapsed.id, await collection(lapsed.id));

      const batch = await pick("links", 6);

      expect(ids(batch).sort((a, b) => a - b)).toEqual(
        [...firstLinks, ...secondLinks].sort((a, b) => a - b)
      );
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: lapsed.id } }))
          .lastPickedAt
      ).toBeNull();
    });

    it("leaves AI tagging and indexing to subscribers", async () => {
      const paying = await subscriber();
      const payingLinks = await pending(
        "tags",
        1,
        paying.id,
        await collection(paying.id)
      );
      const others = await unsubscribedUsers();
      const otherLinks: number[] = [];
      for (const other of others)
        otherLinks.push(
          ...(await pending("tags", 2, other.id, await collection(other.id)))
        );

      expect(ids(await pick("tags", 10))).toEqual(payingLinks);
      await expectPicks("tags", payingLinks);
      expect(
        await prisma.link.count({
          where: { id: { in: otherLinks }, aiTagged: false },
        })
      ).toBe(otherLinks.length);
      expect(
        await prisma.link.count({
          where: { AND: [{ id: { in: otherLinks } }, linksToIndexWhere()] },
        })
      ).toBe(0);
    });

    it("changes nothing without billing", async () => {
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      const first = await user("first");
      const second = await user("second", { createdDaysAgo: 400 });
      const firstLinks = await pending(
        "links",
        3,
        first.id,
        await collection(first.id)
      );
      const secondLinks = await pending(
        "links",
        3,
        second.id,
        await collection(second.id)
      );

      const batch = await pick("links", 4);

      expect(batch).toHaveLength(4);
      expect(new Set(ids(batch)).size).toBe(4);
      expect(batch.filter((l) => firstLinks.includes(l.id))).toHaveLength(2);
      expect(batch.filter((l) => secondLinks.includes(l.id))).toHaveLength(2);
    });

    it("with a date, takes only unsubscribed users' links saved before that day", async () => {
      vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", "2026-06-01");
      const paying = await subscriber();
      const payingCollection = await collection(paying.id);
      const payingLate = await link(paying.id, payingCollection, {
        createdAt: new Date("2026-07-01T00:00:00.000Z"),
      });
      const [lapsed] = await unsubscribedUsers();
      const lapsedCollection = await collection(lapsed.id);
      const at = (iso: string) =>
        link(lapsed.id, lapsedCollection, { createdAt: new Date(iso) });
      const longBefore = await at("2025-01-01T00:00:00.000Z");
      const justBefore = await at("2026-05-31T23:59:59.999Z");
      await at("2026-06-01T00:00:00.000Z");
      await at("2026-07-01T00:00:00.000Z");

      const batch = await pick("links", 10);

      expect(batch[0].id).toBe(payingLate);
      expect(ids(batch.slice(1)).sort((a, b) => a - b)).toEqual(
        [longBefore, justBefore].sort((a, b) => a - b)
      );
    });

    it("with a date, doesn't hand a slot to someone whose links are all newer", async () => {
      vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", "2026-06-01");
      // Created first, so a turn would go to this one before the others
      const newer = await user("newer");
      const newerCollection = await collection(newer.id);
      for (let i = 0; i < 3; i++)
        await link(newer.id, newerCollection, {
          createdAt: new Date("2026-07-01T00:00:00.000Z"),
        });
      const older: number[] = [];
      for (let i = 0; i < 2; i++) {
        const someone = await user(`older-${i}`);
        older.push(
          await link(someone.id, await collection(someone.id), {
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
          })
        );
      }

      expect(ids(await pick("links", 2)).sort((a, b) => a - b)).toEqual(
        older.sort((a, b) => a - b)
      );
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: newer.id } }))
          .lastPickedAt
      ).toBeNull();
    });

    it.each(["yes", "1", "TRUE", "2026-02-30", "2026-1-05", "06/01/2026"])(
      "turns down %j and leaves unsubscribed users alone",
      async (value) => {
        vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", value);
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const [lapsed] = await unsubscribedUsers();
        await pending("links", 2, lapsed.id, await collection(lapsed.id));

        expect(await pick("links", 5)).toEqual([]);
        expect(error).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining("PRESERVE_UNSUBSCRIBED_LINKS")
        );
      }
    );

    it.each(["", "false", "  "])(
      "is off without complaint for %j",
      async (value) => {
        vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", value);
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const [lapsed] = await unsubscribedUsers();
        await pending("links", 2, lapsed.id, await collection(lapsed.id));

        expect(await pick("links", 5)).toEqual([]);
        expect(error).not.toHaveBeenCalled();
      }
    );

    it("reads the setting with spaces around it", async () => {
      vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", " true ");
      const [lapsed] = await unsubscribedUsers();
      const lapsedLinks = await pending(
        "links",
        2,
        lapsed.id,
        await collection(lapsed.id)
      );

      expect(ids(await pick("links", 5)).sort((a, b) => a - b)).toEqual(
        [...lapsedLinks].sort((a, b) => a - b)
      );
    });

    it("still skips unsubscribed users who haven't verified their email", async () => {
      vi.stubEnv("NEXT_PUBLIC_EMAIL_PROVIDER", "true");
      const verified = await user("verified");
      const unverified = await user("unverified", { emailVerified: null });
      const verifiedLinks = await pending(
        "links",
        2,
        verified.id,
        await collection(verified.id)
      );
      await pending("links", 2, unverified.id, await collection(unverified.id));

      expect(ids(await pick("links", 50)).sort((a, b) => a - b)).toEqual(
        [...verifiedLinks].sort((a, b) => a - b)
      );
    });

    it("counts a user on trial as unsubscribed when a card is required", async () => {
      vi.stubEnv("NEXT_PUBLIC_REQUIRE_CC", "true");
      const paying = await subscriber();
      const payingLinks = await pending(
        "links",
        2,
        paying.id,
        await collection(paying.id)
      );
      const onTrial = await user("trial", { createdDaysAgo: 1 });
      const trialLinks = await pending(
        "links",
        2,
        onTrial.id,
        await collection(onTrial.id)
      );

      expect(ids(await pick("links", 2)).sort((a, b) => a - b)).toEqual(
        [...payingLinks].sort((a, b) => a - b)
      );
      expect(
        ids(await pick("links", 4))
          .slice(2)
          .sort((a, b) => a - b)
      ).toEqual([...trialLinks].sort((a, b) => a - b));
    });

    it("keeps someone with any active subscription, or on trial, among subscribers", async () => {
      // Created first, so a spare slot would go to this one before the others
      const [lapsed] = await unsubscribedUsers();
      const admin = await subscriber("admin");
      const seat = await subscription((await user("seat-owner")).id, true);
      const seatedButLapsed = await user("seated", {
        parentSubscriptionId: seat.id,
      });
      await subscription(seatedButLapsed.id, false);
      const onTrial = await user("trial", { createdDaysAgo: 13 });

      const subscribed: number[] = [];
      for (const someone of [admin, seatedButLapsed, onTrial])
        subscribed.push(
          ...(await pending(
            "links",
            1,
            someone.id,
            await collection(someone.id)
          ))
        );
      await pending("links", 3, lapsed.id, await collection(lapsed.id));

      const batch = await pick("links", 3);

      expect(ids(batch).sort((a, b) => a - b)).toEqual(
        subscribed.sort((a, b) => a - b)
      );
    });

    it("takes turns among unsubscribed users from one batch to the next", async () => {
      const first = await user("first");
      const second = await user("second");
      const third = await user("third");
      for (const someone of [first, second, third])
        await pending("links", 3, someone.id, await collection(someone.id));

      const one = await pick("links", 2);
      expect(one.map((l) => l.createdById)).toEqual([first.id, second.id]);

      const two = await pick("links", 2);
      expect(two.map((l) => l.createdById)).toEqual([third.id, first.id]);
    });

    it("spreads the spare slots over more unsubscribed users than fit in a batch", async () => {
      const paying = await subscriber();
      await pending("links", 1, paying.id, await collection(paying.id));
      const others = [];
      for (let i = 0; i < 12; i++) {
        const other = await user(`other-${i}`);
        others.push(other);
        await pending("links", 3, other.id, await collection(other.id));
      }

      const seen = new Set<number>();
      for (let pass = 0; pass < 3; pass++) {
        const batch = await pick("links", 5);
        expect(batch).toHaveLength(5);
        const owners = batch.slice(1).map((l) => l.createdById!);
        expect(new Set(owners).size).toBe(4);
        owners.forEach((id) => seen.add(id));
      }

      expect(seen.size).toBe(12);
    });

    it("marks unsubscribed users as picked without changing their account's updatedAt", async () => {
      const { isUnsubscribed } = await import("../workers/indexCleanup.js");
      const gone = await user("gone", {
        createdDaysAgo: 120,
        updatedDaysAgo: 90,
      });
      await pending("links", 2, gone.id, await collection(gone.id));

      const read = () =>
        prisma.user.findUniqueOrThrow({
          where: { id: gone.id },
          select: {
            id: true,
            createdAt: true,
            updatedAt: true,
            lastPickedAt: true,
            subscriptions: {
              select: { active: true, currentPeriodEnd: true, updatedAt: true },
            },
            parentSubscription: {
              select: { active: true, currentPeriodEnd: true, updatedAt: true },
            },
          },
        });

      const before = await read();
      expect(isUnsubscribed(before, Date.now(), 14)).toBe(true);

      const pickedAt = Date.now();
      expect(await pick("links", 5)).toHaveLength(2);

      const after = await read();
      expect(after.updatedAt).toEqual(before.updatedAt);
      expect(after.lastPickedAt).not.toBeNull();
      expect(Math.abs(after.lastPickedAt!.getTime() - pickedAt)).toBeLessThan(
        60000
      );
      expect(isUnsubscribed(after, Date.now(), 14)).toBe(true);
    });
  });
});
