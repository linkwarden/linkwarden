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
import type * as GetLinkBatchFairly from "./getLinkBatchFairly";
import type * as IndexCleanup from "../workers/indexCleanup";

// Which links the preservation worker gets when billing is on and the spare
// slots of a batch may go to users without a subscription or trial
// (PRESERVE_UNSUBSCRIBED_LINKS). Runs against a real database (DATABASE_URL).

const { scope } = vi.hoisted(() => ({
  // Only these users and links are picked or counted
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
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);
const unique = () =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

const load = async () => {
  vi.resetModules();
  return (await import(
    "./getLinkBatchFairly.js"
  )) as unknown as typeof GetLinkBatchFairly;
};

type Kind =
  | "subscribed"
  | "seat"
  | "trial"
  | "lapsed"
  | "lapsedSeat"
  | "expiredTrial"
  | "unverified";

const makeSubscription = (userId: number, active: boolean) =>
  prisma.subscription.create({
    data: {
      active,
      provider: "STRIPE",
      stripeSubscriptionId: `sub_${unique()}`,
      currentPeriodStart: daysAgo(60),
      currentPeriodEnd: active ? new Date(Date.now() + 30 * DAY) : daysAgo(30),
      userId,
    },
  });

const rawUser = async (
  label: string,
  data: {
    createdAt?: Date;
    updatedAt?: Date;
    emailVerified?: Date | null;
    parentSubscriptionId?: number;
    lastPickedAt?: Date | null;
  } = {}
) => {
  const created = await prisma.user.create({
    data: {
      username: `${label}-${unique()}`,
      email: `${label}-${unique()}@spare.test`,
      createdAt: data.createdAt ?? daysAgo(90),
      updatedAt: data.updatedAt ?? daysAgo(45),
      emailVerified:
        data.emailVerified === undefined ? new Date() : data.emailVerified,
      parentSubscriptionId: data.parentSubscriptionId,
      lastPickedAt: data.lastPickedAt ?? null,
      aiTaggingMethod: AiTaggingMethod.GENERATE,
    },
  });
  scope.userIds.push(created.id);
  return created;
};

const makeUser = async (kind: Kind) => {
  switch (kind) {
    case "subscribed": {
      const u = await rawUser(kind);
      await makeSubscription(u.id, true);
      return u;
    }
    case "seat": {
      const owner = await rawUser("seat-owner");
      const sub = await makeSubscription(owner.id, true);
      return rawUser(kind, { parentSubscriptionId: sub.id });
    }
    case "trial":
      return rawUser(kind, { createdAt: daysAgo(2) });
    case "lapsed": {
      const u = await rawUser(kind);
      await makeSubscription(u.id, false);
      return u;
    }
    case "lapsedSeat": {
      const owner = await rawUser("lapsed-seat-owner");
      const sub = await makeSubscription(owner.id, false);
      return rawUser(kind, { parentSubscriptionId: sub.id });
    }
    case "expiredTrial":
      return rawUser(kind);
    case "unverified":
      return rawUser(kind, { emailVerified: null });
  }
};

const collectionOf = async (ownerId: number) =>
  (
    await prisma.collection.create({
      data: { name: "Spare slot test", ownerId, createdById: ownerId },
    })
  ).id;

let order = 0;
let clock = Date.UTC(2026, 0, 1);

const makeLink = async (
  createdById: number | null,
  collectionId: number,
  data: {
    url?: string | null;
    lastPreserved?: Date | null;
    aiTagged?: boolean;
    createdAt?: Date;
  } = {}
) => {
  const created = await prisma.link.create({
    data: {
      // Distinct, increasing save times unless one is given
      createdAt: data.createdAt ?? new Date((clock += 60000)),
      url:
        data.url === undefined ? `https://example.com/${unique()}` : data.url,
      type: "url",
      name: "Spare slot link",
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

// A user of `kind` with `count` links waiting for preservation (or, in tags
// mode, preserved and waiting for tags)
const withLinks = async (kind: Kind, count: number, mode: Mode = "links") => {
  const u = await makeUser(kind);
  const collectionId = await collectionOf(u.id);
  const ids: number[] = [];
  for (let i = 0; i < count; i++)
    ids.push(
      await makeLink(u.id, collectionId, {
        lastPreserved: mode === "tags" ? new Date() : null,
      })
    );
  return { user: u, collectionId, ids };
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
  const mod = await load();
  return (await quietly(() => mod.default({ maxBatchLinks, mode }))).map(
    (l) => l.id
  );
};

const markDone = (ids: number[], mode: Mode) =>
  prisma.link.updateMany({
    where: { id: { in: ids } },
    data: mode === "tags" ? { aiTagged: true } : { lastPreserved: new Date() },
  });

// Runs the worker loop until the picker returns nothing, and returns every
// batch it got
const drain = async (mode: Mode, size: number) => {
  const batches: number[][] = [];
  for (let pass = 0; pass < 200; pass++) {
    const batch = await pick(mode, size);
    if (batch.length === 0) return batches;
    batches.push(batch);
    await markDone(batch, mode);
  }
  throw new Error("The picker never ran out of links");
};

const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);

beforeAll(async () => {
  await import("dotenv/config");
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL must be set to run this suite.");
  await prisma.$connect();
});

beforeEach(() => {
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_spare_slots");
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
  const userIds = scope.userIds.splice(0, scope.userIds.length);
  // Seat holders first, then the owners of their subscriptions
  await prisma.user.updateMany({
    where: { id: { in: userIds } },
    data: { parentSubscriptionId: null },
  });
  for (const id of userIds)
    await prisma.user.delete({ where: { id } }).catch(() => {});
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe.sequential("spare batch slots for unsubscribed users", () => {
  describe("what stays the same", () => {
    it.each(["", "false"])(
      "with the setting at %j, unsubscribed users' links are never picked, even with the batch empty",
      async (value) => {
        vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", value);
        const sub = await withLinks("subscribed", 2);
        await withLinks("expiredTrial", 3);
        await withLinks("lapsed", 3);

        const batches = await drain("links", 5);
        expect(sorted(batches.flat())).toEqual(sorted(sub.ids));
      }
    );

    it("without billing, everyone is picked and a date setting cuts nobody off", async () => {
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", "2020-01-01");
      const a = await withLinks("expiredTrial", 2);
      const b = await withLinks("lapsed", 2);

      const batch = await pick("links", 10);
      expect(sorted(batch)).toEqual(sorted([...a.ids, ...b.ids]));
    });

    it("the count of links left still only counts subscribed users", async () => {
      vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", "true");
      await withLinks("subscribed", 2);
      await withLinks("trial", 1);
      await withLinks("expiredTrial", 4);
      const mod = await load();
      expect(await mod.countLinksLeft("links")).toBe(3);
    });

    it("subscribed users still take turns by when they were last picked", async () => {
      vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", "true");
      const a = await withLinks("subscribed", 3);
      const b = await withLinks("subscribed", 3);
      await prisma.user.update({
        where: { id: a.user.id },
        data: { lastPickedAt: new Date() },
      });

      const first = await pick("links", 1);
      expect(b.ids).toContain(first[0]);
    });
  });

  describe("with PRESERVE_UNSUBSCRIBED_LINKS=true", () => {
    beforeEach(() => vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", "true"));

    it("fills only the slots subscribed users leave free, subscribed links first", async () => {
      const sub = await withLinks("subscribed", 2);
      const lapsed = await withLinks("expiredTrial", 10);

      const batch = await pick("links", 5);
      expect(batch).toHaveLength(5);
      expect(sorted(batch.slice(0, 2))).toEqual(sorted(sub.ids));
      for (const id of batch.slice(2)) expect(lapsed.ids).toContain(id);
    });

    it("takes no unsubscribed links while subscribed ones fill the batch", async () => {
      const sub = await withLinks("subscribed", 6);
      const trial = await withLinks("trial", 2);
      const lapsed = await withLinks("lapsed", 5);

      const batch = await pick("links", 5);
      expect(batch).toHaveLength(5);
      for (const id of batch) expect([...sub.ids, ...trial.ids]).toContain(id);

      const after = await prisma.user.findUniqueOrThrow({
        where: { id: lapsed.user.id },
      });
      expect(after.lastPickedAt).toBeNull();
    });

    it("drains subscribed links before reaching unsubscribed ones, and picks every link once", async () => {
      const sub = await withLinks("subscribed", 7);
      const seat = await withLinks("seat", 3);
      const lapsed = await withLinks("lapsed", 6);
      const expired = await withLinks("expiredTrial", 4);
      const subscribedIds = new Set([...sub.ids, ...seat.ids]);

      const batches = await drain("links", 4);
      const all = batches.flat();
      expect(new Set(all).size).toBe(all.length);
      expect(sorted(all)).toEqual(
        sorted([...sub.ids, ...seat.ids, ...lapsed.ids, ...expired.ids])
      );

      // No batch has an unsubscribed link while a later batch still has a
      // subscribed one
      const lastSubscribedBatch = Math.max(
        ...batches.map((b, i) =>
          b.some((id) => subscribedIds.has(id)) ? i : -1
        )
      );
      const firstSpareBatch = batches.findIndex((b) =>
        b.some((id) => !subscribedIds.has(id))
      );
      expect(firstSpareBatch).toBeGreaterThanOrEqual(lastSubscribedBatch);
      // Every batch but the last is full
      for (const b of batches.slice(0, -1)) expect(b).toHaveLength(4);
    });

    it("counts every way of being without a subscription or trial as unsubscribed", async () => {
      // An active subscription has to exist for the NOT IN / NULL case
      await makeUser("subscribed");
      const lapsed = await withLinks("lapsed", 1);
      const lapsedSeat = await withLinks("lapsedSeat", 1);
      const expired = await withLinks("expiredTrial", 1);

      const batch = await pick("links", 10);
      expect(sorted(batch)).toEqual(
        sorted([...lapsed.ids, ...lapsedSeat.ids, ...expired.ids])
      );
    });

    it("with a card required, a new account without a subscription only gets spare slots", async () => {
      vi.stubEnv("NEXT_PUBLIC_REQUIRE_CC", "true");
      const sub = await withLinks("subscribed", 1);
      const fresh = await withLinks("trial", 3);

      const batch = await pick("links", 2);
      expect(batch[0]).toBe(sub.ids[0]);
      expect(fresh.ids).toContain(batch[1]);
      const mod = await load();
      expect(await mod.countLinksLeft("links")).toBe(1);
    });

    it("still leaves out unverified accounts when emails are verified", async () => {
      vi.stubEnv("NEXT_PUBLIC_EMAIL_PROVIDER", "true");
      const verified = await withLinks("expiredTrial", 1);
      await withLinks("unverified", 3);

      expect(await pick("links", 5)).toEqual(verified.ids);
    });

    it("never hands unsubscribed users' links to the AI tagging worker", async () => {
      const sub = await withLinks("subscribed", 1, "tags");
      await withLinks("lapsed", 3, "tags");
      await withLinks("expiredTrial", 3, "tags");

      const batches = await drain("tags", 5);
      expect(batches.flat()).toEqual(sub.ids);
      const mod = await load();
      expect(await mod.countLinksLeft("tags")).toBe(0);
    });

    it("an unsubscribed user's link is not tagged after it's preserved in a spare slot", async () => {
      const lapsed = await withLinks("lapsed", 2);
      const preserved = await pick("links", 5);
      expect(sorted(preserved)).toEqual(sorted(lapsed.ids));
      await markDone(preserved, "links");

      expect(await pick("tags", 5)).toEqual([]);
    });

    it("splits the spare slots between unsubscribed users in turns", async () => {
      const a = await withLinks("lapsed", 6);
      const b = await withLinks("expiredTrial", 6);
      const c = await withLinks("lapsedSeat", 6);

      const owners = (batch: number[]) =>
        batch.map((id) =>
          a.ids.includes(id)
            ? "a"
            : b.ids.includes(id)
              ? "b"
              : c.ids.includes(id)
                ? "c"
                : "?"
        );

      expect(owners(await pick("links", 3)).sort()).toEqual(["a", "b", "c"]);

      // Two slots for three users: nobody waits more than one batch
      const seen: string[] = [];
      for (let i = 0; i < 2; i++) {
        const batch = await pick("links", 2);
        await markDone(batch, "links");
        expect(new Set(owners(batch)).size).toBe(2);
        seen.push(...owners(batch));
      }
      expect(new Set(seen)).toEqual(new Set(["a", "b", "c"]));
    });

    it("records the pick without touching the user's updatedAt, which the index cleanup reads", async () => {
      const updatedAt = daysAgo(45);
      const u = await rawUser("lapsed-cleanup", { updatedAt });
      const collectionId = await collectionOf(u.id);
      await makeLink(u.id, collectionId);

      const read = () =>
        prisma.user.findUniqueOrThrow({
          where: { id: u.id },
          include: { subscriptions: true, parentSubscription: true },
        });
      const { isUnsubscribed } = (await import(
        "../workers/indexCleanup.js"
      )) as unknown as typeof IndexCleanup;
      expect(isUnsubscribed((await read()) as any, Date.now(), 14)).toBe(true);

      expect(await pick("links", 3)).toHaveLength(1);
      const after = await read();
      expect(after.updatedAt.getTime()).toBe(updatedAt.getTime());
      expect(after.lastPickedAt).not.toBeNull();
      expect(isUnsubscribed(after as any, Date.now(), 14)).toBe(true);
    });

    it("leaves out links without a URL, already preserved ones, and ones with no creator", async () => {
      const u = await makeUser("lapsed");
      const collectionId = await collectionOf(u.id);
      const good = await makeLink(u.id, collectionId);
      await makeLink(u.id, collectionId, { url: null });
      await makeLink(u.id, collectionId, { lastPreserved: new Date() });
      await makeLink(null, collectionId);

      expect(await pick("links", 10)).toEqual([good]);
    });

    it("goes by who saved the link, not who owns the collection", async () => {
      const owner = await makeUser("subscribed");
      const member = await makeUser("expiredTrial");
      const ownerCollection = await collectionOf(owner.id);
      const memberLink = await makeLink(member.id, ownerCollection);
      const ownerLinks = [
        await makeLink(owner.id, ownerCollection),
        await makeLink(owner.id, ownerCollection),
      ];

      const batch = await pick("links", 2);
      expect(sorted(batch)).toEqual(sorted(ownerLinks));
      expect(await pick("links", 3)).toEqual([
        ...ownerLinks.sort((x, y) => y - x),
        memberLink,
      ]);
    });

    it("with one slot and no subscribed links, takes the newest unsubscribed link", async () => {
      const lapsed = await withLinks("lapsed", 3);
      expect(await pick("links", 1)).toEqual([lapsed.ids[2]]);
    });

    it("returns nothing for a batch size of zero", async () => {
      await withLinks("lapsed", 3);
      expect(await pick("links", 0)).toEqual([]);
    });

    it("with more unsubscribed users than spare slots, only the ones who got a slot lose their place", async () => {
      const sub = await withLinks("subscribed", 2);
      const others = [];
      for (let i = 0; i < 8; i++) others.push(await withLinks("lapsed", 2));

      const batch = await pick("links", 5);
      expect(batch).toHaveLength(5);
      expect(sorted(batch.slice(0, 2))).toEqual(sorted(sub.ids));

      const winners = others.filter((o) =>
        o.ids.some((id) => batch.includes(id))
      );
      expect(winners).toHaveLength(3);
      const users = await prisma.user.findMany({
        where: { id: { in: others.map((o) => o.user.id) } },
      });
      const picked = users.filter((u) => u.lastPickedAt !== null);
      expect(sorted(picked.map((u) => u.id))).toEqual(
        sorted(winners.map((w) => w.user.id))
      );

      // The next batch goes to unsubscribed users who haven't had a turn
      const next = await pick("links", 5);
      const nextOwners = others.filter((o) =>
        o.ids.some((id) => next.includes(id))
      );
      for (const o of nextOwners) expect(winners).not.toContain(o);
    });

    it.each([" true "])("reads %j as true too", async (value) => {
      vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", value);
      const lapsed = await withLinks("lapsed", 1);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const picked = await pick("links", 5);
      error.mockRestore();
      expect(picked).toEqual(lapsed.ids);
    });
  });

  describe("with PRESERVE_UNSUBSCRIBED_LINKS set to a date", () => {
    beforeEach(() => vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", "2026-06-01"));

    it("only takes unsubscribed links saved before the start of that day (UTC)", async () => {
      const u = await makeUser("lapsed");
      const collectionId = await collectionOf(u.id);
      const before = await makeLink(u.id, collectionId, {
        createdAt: new Date("2026-05-31T23:59:59.999Z"),
      });
      const muchEarlier = await makeLink(u.id, collectionId, {
        createdAt: new Date("2019-01-01T00:00:00.000Z"),
      });
      await makeLink(u.id, collectionId, {
        createdAt: new Date("2026-06-01T00:00:00.000Z"),
      });
      await makeLink(u.id, collectionId, {
        createdAt: new Date("2026-11-01T00:00:00.000Z"),
      });

      const batches = await drain("links", 5);
      expect(sorted(batches.flat())).toEqual(sorted([before, muchEarlier]));
    });

    it("doesn't apply the date to subscribed users", async () => {
      const u = await makeUser("subscribed");
      const collectionId = await collectionOf(u.id);
      const late = await makeLink(u.id, collectionId, {
        createdAt: new Date("2026-11-01T00:00:00.000Z"),
      });
      expect(await pick("links", 5)).toEqual([late]);
    });

    it("an unsubscribed user with only newer links doesn't take a turn from one with older links", async () => {
      const newer = await makeUser("lapsed");
      const newerCollection = await collectionOf(newer.id);
      for (let i = 0; i < 3; i++)
        await makeLink(newer.id, newerCollection, {
          createdAt: new Date(`2026-0${7 + i}-01T00:00:00.000Z`),
        });
      const older = await makeUser("expiredTrial");
      const olderCollection = await collectionOf(older.id);
      const olderIds: number[] = [];
      for (let i = 0; i < 3; i++)
        olderIds.push(
          await makeLink(older.id, olderCollection, {
            createdAt: new Date(`2025-0${1 + i}-01T00:00:00.000Z`),
          })
        );

      expect(sorted(await pick("links", 3))).toEqual(sorted(olderIds));
      const newerAfter = await prisma.user.findUniqueOrThrow({
        where: { id: newer.id },
      });
      expect(newerAfter.lastPickedAt).toBeNull();
    });
  });

  describe("settings that aren't true or a date", () => {
    it.each(["yes", "1", "2026-13-01", "2026-02-30", "2026/06/01", "June 1"])(
      "%j leaves unsubscribed users' links alone and says why",
      async (value) => {
        vi.stubEnv("PRESERVE_UNSUBSCRIBED_LINKS", value);
        await withLinks("lapsed", 2);
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const picked = await pick("links", 5);
        expect(picked).toEqual([]);
        expect(error).toHaveBeenCalled();
      }
    );
  });
});
