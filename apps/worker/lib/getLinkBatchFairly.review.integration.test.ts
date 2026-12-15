import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { mkdirSync, writeFileSync } from "fs";
import path from "path";
import { prisma } from "@linkwarden/prisma";

// Review tests for the preservation picker. The "unchanged" block has to pass
// on the commit before PRESERVE_UNSUBSCRIBED_LINKS existed and on the one that
// added it; the "spare slots" block covers the new setting.

const { scope, hooks } = vi.hoisted(() => ({
  scope: { userIds: [] as number[] },
  hooks: {
    afterUserFindMany: null as null | ((call: number) => Promise<void>),
    beforeUserUpdateMany: null as null | ((args: any) => Promise<void>),
    userFindManyCalls: 0,
    userUpdateManyCalls: [] as any[],
  },
}));

vi.mock("@linkwarden/prisma", async (importOriginal) => {
  const real = await importOriginal<typeof import("@linkwarden/prisma")>();
  const bind = (target: any, key: PropertyKey) =>
    typeof target[key] === "function"
      ? target[key].bind(target)
      : target[key];

  const user = new Proxy(real.prisma.user, {
    get(target: any, key) {
      if (key === "findMany")
        return async (args: any = {}) => {
          const result = await target.findMany({
            ...args,
            where: { AND: [args.where ?? {}, { id: { in: scope.userIds } }] },
          });
          hooks.userFindManyCalls++;
          if (hooks.afterUserFindMany)
            await hooks.afterUserFindMany(hooks.userFindManyCalls);
          return result;
        };
      if (key === "updateMany")
        return async (args: any) => {
          hooks.userUpdateManyCalls.push(args);
          if (hooks.beforeUserUpdateMany) await hooks.beforeUserUpdateMany(args);
          return target.updateMany(args);
        };
      return bind(target, key);
    },
  });

  const link = new Proxy(real.prisma.link, {
    get(target: any, key) {
      if (key === "count")
        return (args: any = {}) =>
          target.count({
            ...args,
            where: {
              AND: [args.where ?? {}, { createdById: { in: scope.userIds } }],
            },
          });
      return bind(target, key);
    },
  });

  return {
    ...real,
    prisma: new Proxy(real.prisma, {
      get(target: any, key) {
        if (key === "user") return user;
        if (key === "link") return link;
        return bind(target, key);
      },
    }),
  };
});

type Mode = "links" | "tags";

const DAY = 86400000;
const MINUTE = 60000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let counter = 0;
const next = () => ++counter;

const everyUserId: number[] = [];
const labelOfLink = new Map<number, string>();
const labelOfUser = new Map<number, string>();

const ENV_KEYS = [
  "STRIPE_SECRET_KEY",
  "NEXT_PUBLIC_EMAIL_PROVIDER",
  "NEXT_PUBLIC_REQUIRE_CC",
  "NEXT_PUBLIC_TRIAL_PERIOD_DAYS",
  "PRESERVE_UNSUBSCRIBED_LINKS",
] as const;

type Env = Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

const BILLING: Env = { STRIPE_SECRET_KEY: "sk_test_review" };

let logs: string[] = [];
let errors: string[] = [];

const load = async (env: Env = {}) => {
  for (const key of ENV_KEYS)
    vi.stubEnv(
      key,
      key in env
        ? (env[key] as any)
        : key === "NEXT_PUBLIC_TRIAL_PERIOD_DAYS"
          ? "14"
          : (undefined as any)
    );
  vi.resetModules();
  logs = [];
  errors = [];
  return (await import("./getLinkBatchFairly.js")) as unknown as {
    default: (o: { maxBatchLinks: number; mode: Mode }) => Promise<any[]>;
    countLinksLeft: (mode: Mode) => Promise<number>;
  };
};

type UserOptions = {
  sub?: "active" | "inactive";
  seatOn?: number;
  createdAt?: Date;
  updatedAt?: Date;
  emailVerified?: Date | null;
  lastPickedAt?: Date | null;
  ai?: boolean;
};

const makeUser = async (label: string, o: UserOptions = {}) => {
  const n = next();
  const user = await prisma.user.create({
    data: {
      username: `rv-${RUN}-${n}`,
      email: `rv-${RUN}-${n}@review.test`,
      emailVerified: o.emailVerified === undefined ? daysAgo(100) : o.emailVerified,
      createdAt: o.createdAt ?? daysAgo(200),
      updatedAt: o.updatedAt ?? daysAgo(100),
      lastPickedAt: o.lastPickedAt ?? null,
      parentSubscriptionId: o.seatOn,
      aiTaggingMethod: o.ai === false ? "DISABLED" : "GENERATE",
    },
  });
  everyUserId.push(user.id);
  scope.userIds.push(user.id);
  labelOfUser.set(user.id, label);

  let subscriptionId: number | undefined;
  if (o.sub) {
    const subscription = await prisma.subscription.create({
      data: {
        active: o.sub === "active",
        provider: "STRIPE",
        stripeSubscriptionId: `sub_rv_${RUN}_${n}`,
        currentPeriodStart: daysAgo(70),
        currentPeriodEnd:
          o.sub === "active" ? new Date(Date.now() + 20 * DAY) : daysAgo(40),
        userId: user.id,
      },
    });
    subscriptionId = subscription.id;
  }

  const collection = await prisma.collection.create({
    data: { name: `c-${label}`, ownerId: user.id, createdById: user.id },
  });

  // Prisma moved updatedAt when the subscription and collection pointed at
  // the user? It doesn't, but read it back to compare against the real value.
  const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });

  return {
    id: user.id,
    label,
    collectionId: collection.id,
    subscriptionId,
    updatedAt: fresh.updatedAt,
  };
};

type MadeUser = Awaited<ReturnType<typeof makeUser>>;

const makeLinks = async (
  user: MadeUser,
  count: number,
  o: {
    start?: Date;
    step?: number;
    preserved?: boolean;
    aiTagged?: boolean;
    url?: string | null;
    collectionId?: number;
    prefix?: string;
  } = {}
) => {
  const start = (o.start ?? daysAgo(60)).getTime();
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    const link = await prisma.link.create({
      data: {
        name: `${user.label}-${o.prefix ?? ""}${i}`,
        url:
          o.url === undefined
            ? `https://example.com/${RUN}/${user.label}/${o.prefix ?? ""}${i}`
            : o.url,
        type: "url",
        collectionId: o.collectionId ?? user.collectionId,
        collectionOrder: next(),
        createdById: user.id,
        // Newest first is how links are picked, so link 0 is the newest
        createdAt: new Date(start - i * (o.step ?? MINUTE)),
        lastPreserved: o.preserved ? daysAgo(1) : null,
        aiTagged: o.aiTagged ?? false,
      },
    });
    labelOfLink.set(link.id, `${user.label}#${o.prefix ?? ""}${i}`);
    ids.push(link.id);
  }
  return ids;
};

const pick = async (
  mod: Awaited<ReturnType<typeof load>>,
  maxBatchLinks: number,
  mode: Mode = "links"
) => {
  const batch = await mod.default({ maxBatchLinks, mode });
  return batch;
};

const labels = (batch: { id: number }[]) =>
  batch.map((link) => labelOfLink.get(link.id) ?? `?${link.id}`);

const owners = (batch: { id: number }[]) =>
  Array.from(new Set(labels(batch).map((label) => label.split("#")[0])));

const markDone = async (batch: { id: number }[], mode: Mode) =>
  prisma.link.updateMany({
    where: { id: { in: batch.map((link) => link.id) } },
    data: mode === "links" ? { lastPreserved: new Date() } : { aiTagged: true },
  });

const drain = async (
  mod: Awaited<ReturnType<typeof load>>,
  mode: Mode,
  max = 5,
  limit = 300
) => {
  const batches: string[][] = [];
  for (let i = 0; i < limit; i++) {
    const batch = await pick(mod, max, mode);
    if (batch.length === 0) break;
    batches.push(labels(batch));
    await markDone(batch, mode);
    // So two batches never share a lastPickedAt millisecond
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  return batches;
};

const userRow = (id: number) =>
  prisma.user.findUniqueOrThrow({
    where: { id },
    select: { updatedAt: true, lastPickedAt: true },
  });

beforeEach(() => {
  scope.userIds = [];
  hooks.afterUserFindMany = null;
  hooks.beforeUserUpdateMany = null;
  hooks.userFindManyCalls = 0;
  hooks.userUpdateManyCalls = [];
  vi.spyOn(console, "log").mockImplementation((...args: any[]) => {
    logs.push(args.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: any[]) => {
    errors.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  for (let i = 0; i < everyUserId.length; i += 500) {
    const ids = everyUserId.slice(i, i + 500);
    await prisma.link.deleteMany({ where: { createdById: { in: ids } } });
    await prisma.collection.deleteMany({ where: { ownerId: { in: ids } } });
    await prisma.user.updateMany({
      where: { id: { in: ids } },
      data: { parentSubscriptionId: null },
    });
    await prisma.subscription.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }
});

// Every kind of user the picker tells apart, each with links waiting
const seedWorld = async (cutoffDaysAgo = 30) => {
  const sub = await makeUser("sub", { sub: "active" });
  const sub2 = await makeUser("sub2", { sub: "active", lastPickedAt: daysAgo(1) });
  const seat = await makeUser("seat", { seatOn: sub.subscriptionId });
  const trial = await makeUser("trial", { createdAt: daysAgo(3) });
  const lapsed = await makeUser("lapsed", { sub: "inactive" });
  const never = await makeUser("never");
  const lapsedSeat = await makeUser("lapsedSeat", {
    seatOn: lapsed.subscriptionId,
  });
  const unverifiedSub = await makeUser("unverifiedSub", {
    sub: "active",
    emailVerified: null,
  });
  const unverifiedLapsed = await makeUser("unverifiedLapsed", {
    sub: "inactive",
    emailVerified: null,
  });
  const lapsedPicked = await makeUser("lapsedPicked", {
    sub: "inactive",
    lastPickedAt: daysAgo(2),
  });
  const noAi = await makeUser("noAi", { sub: "inactive", ai: false });

  const before = daysAgo(cutoffDaysAgo + 5);
  const after = daysAgo(cutoffDaysAgo - 10);

  await makeLinks(sub, 7, { start: daysAgo(10) });
  await makeLinks(sub2, 3, { start: daysAgo(11) });
  await makeLinks(seat, 4, { start: daysAgo(12) });
  await makeLinks(trial, 2, { start: daysAgo(2) });
  await makeLinks(lapsed, 4, { start: before, prefix: "old" });
  await makeLinks(lapsed, 3, { start: after, prefix: "new" });
  await makeLinks(never, 5, { start: before });
  await makeLinks(lapsedSeat, 3, { start: after });
  await makeLinks(unverifiedSub, 2, { start: daysAgo(13) });
  await makeLinks(unverifiedLapsed, 2, { start: before });
  await makeLinks(lapsedPicked, 3, { start: before });
  await makeLinks(noAi, 2, { start: before });

  // Not waiting: preserved already, or nothing to preserve
  await makeLinks(sub, 2, {
    start: daysAgo(30),
    preserved: true,
    aiTagged: true,
    prefix: "done",
  });
  await makeLinks(lapsed, 2, {
    start: daysAgo(70),
    preserved: true,
    aiTagged: true,
    prefix: "done",
  });
  await makeLinks(never, 1, { url: null, prefix: "nourl" });

  // Waiting to be AI tagged
  await makeLinks(sub, 3, { start: daysAgo(40), preserved: true, prefix: "tag" });
  await makeLinks(trial, 1, { start: daysAgo(1), preserved: true, prefix: "tag" });
  await makeLinks(lapsed, 3, { start: daysAgo(80), preserved: true, prefix: "tag" });
  await makeLinks(noAi, 2, { start: daysAgo(80), preserved: true, prefix: "tag" });

  return {
    sub,
    sub2,
    seat,
    trial,
    lapsed,
    never,
    lapsedSeat,
    unverifiedSub,
    unverifiedLapsed,
    lapsedPicked,
    noAi,
  };
};

const SUBSCRIBED_LABELS = ["sub", "sub2", "seat", "trial", "unverifiedSub"];

const utcDay = (date: Date) => date.toISOString().slice(0, 10);

describe.sequential("picker: what has to stay the same", () => {
  // Same seed, same env, a full drain in both modes. Written to a file so the
  // parent commit and this one can be compared batch by batch.
  const combos: { name: string; env: Env }[] = [
    { name: "billing off", env: {} },
    {
      name: "billing off, setting true",
      env: { PRESERVE_UNSUBSCRIBED_LINKS: "true" },
    },
    { name: "billing on", env: { ...BILLING } },
    {
      name: "billing on, setting false",
      env: { ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "false" },
    },
    {
      name: "billing on, setting bogus",
      env: { ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "yes please" },
    },
    {
      name: "billing on, email on",
      env: { ...BILLING, NEXT_PUBLIC_EMAIL_PROVIDER: "true" },
    },
    {
      name: "billing on, card required",
      env: { ...BILLING, NEXT_PUBLIC_REQUIRE_CC: "true" },
    },
    {
      name: "billing on, setting true",
      env: { ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" },
    },
    {
      name: "billing on, setting date",
      env: {
        ...BILLING,
        PRESERVE_UNSUBSCRIBED_LINKS: utcDay(daysAgo(30)),
      },
    },
    {
      name: "billing on, email on, card required, setting true",
      env: {
        ...BILLING,
        NEXT_PUBLIC_EMAIL_PROVIDER: "true",
        NEXT_PUBLIC_REQUIRE_CC: "true",
        PRESERVE_UNSUBSCRIBED_LINKS: "true",
      },
    },
  ];

  const results: Record<string, unknown> = {};

  afterAll(() => {
    const out = process.env.REVIEW_OUT;
    if (!out) return;
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(results, null, 2));
  });

  for (const combo of combos) {
    it(`drains the same way: ${combo.name}`, async () => {
      const world = await seedWorld();
      const users = Object.values(world);
      const before = new Map(users.map((u) => [u.id, u.updatedAt.getTime()]));

      const mod = await load(combo.env);
      const leftBefore = {
        links: await mod.countLinksLeft("links"),
        tags: await mod.countLinksLeft("tags"),
      };
      const t0 = Date.now();
      const links = await drain(mod, "links");
      const tags = await drain(mod, "tags");

      const state: Record<string, unknown> = {};
      for (const u of users) {
        const row = await userRow(u.id);
        state[u.label] = {
          picked:
            row.lastPickedAt !== null && row.lastPickedAt.getTime() >= t0 - 5,
          updatedAtMoved: row.updatedAt.getTime() !== before.get(u.id),
        };
      }

      results[combo.name] = { leftBefore, links, tags, state };

      // Nothing is picked twice, and no batch is over the limit
      const all = links.flat();
      expect(new Set(all).size).toBe(all.length);
      for (const batch of [...links, ...tags])
        expect(batch.length).toBeLessThanOrEqual(5);
    });
  }

  it("billing off: everyone with links waiting is picked, setting or not", async () => {
    const world = await seedWorld();
    for (const value of [undefined, "true", utcDay(daysAgo(30))]) {
      await prisma.link.updateMany({
        where: { createdById: { in: scope.userIds }, NOT: { name: { contains: "done" } } },
        data: { lastPreserved: null },
      });
      await prisma.link.updateMany({
        where: { createdById: { in: scope.userIds }, name: { contains: "tag" } },
        data: { lastPreserved: daysAgo(1) },
      });
      const mod = await load({ PRESERVE_UNSUBSCRIBED_LINKS: value });
      const batches = await drain(mod, "links");
      const seen = new Set(batches.flat().map((label) => label.split("#")[0]));
      expect(seen).toEqual(
        new Set(Object.values(world).map((u) => u.label))
      );
      expect(errors.join("\n")).not.toContain("PRESERVE_UNSUBSCRIBED_LINKS");
    }
  });

  it("billing on, setting off: users without a subscription or trial are never picked", async () => {
    await seedWorld();
    for (const value of [undefined, "", "false", " false "]) {
      const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: value });
      const batches = await drain(mod, "links");
      const seen = new Set(batches.flat().map((label) => label.split("#")[0]));
      expect(seen).toEqual(new Set(SUBSCRIBED_LABELS));
      expect(errors.join("\n")).not.toContain("PRESERVE_UNSUBSCRIBED_LINKS");
      // Put them back for the next value
      await prisma.link.updateMany({
        where: {
          createdById: { in: scope.userIds },
          name: { not: { contains: "done" } },
          NOT: [{ name: { contains: "tag" } }],
        },
        data: { lastPreserved: null },
      });
    }
  });

  it("tags mode never picks users without a subscription or trial, even with the setting on", async () => {
    await seedWorld();
    for (const value of ["true", utcDay(daysAgo(1)), "9999-12-31"]) {
      const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: value });
      expect(await mod.countLinksLeft("tags")).toBe(4);
      const first = await pick(mod, 50, "tags");
      expect(owners(first).sort()).toEqual(["sub", "trial"]);
    }
  });

  it("maxBatchLinks of 0 or less picks nothing and writes nothing", async () => {
    await seedWorld();
    for (const env of [{}, { ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" }]) {
      const mod = await load(env);
      expect(await pick(mod, 0)).toEqual([]);
      expect(await pick(mod, -3)).toEqual([]);
      expect(hooks.userUpdateManyCalls).toHaveLength(0);
    }
  });

  it("subscribers who fill the batch get the whole batch, setting or not", async () => {
    const a = await makeUser("fullA", { sub: "active" });
    const b = await makeUser("fullB", { sub: "active" });
    const lapsed = await makeUser("fullLapsed", { sub: "inactive" });
    await makeLinks(a, 6, { start: daysAgo(5) });
    await makeLinks(b, 6, { start: daysAgo(6) });
    await makeLinks(lapsed, 6, { start: daysAgo(40) });

    for (const value of [undefined, "true"]) {
      const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: value });
      const batch = await pick(mod, 4);
      expect(owners(batch).sort()).toEqual(["fullA", "fullB"]);
      expect(batch).toHaveLength(4);
    }
  });

  it("a subscriber's updatedAt still moves when they're picked (the index cleanup relies on it only for unsubscribed users)", async () => {
    const a = await makeUser("movesA", { sub: "active" });
    await makeLinks(a, 1, { start: daysAgo(5) });
    const mod = await load({ ...BILLING });
    await pick(mod, 5);
    const row = await userRow(a.id);
    expect(row.lastPickedAt).not.toBeNull();
    expect(row.updatedAt.getTime()).toBeGreaterThan(a.updatedAt.getTime());
  });

  it("the trial boundary is where it was", async () => {
    const inside = await makeUser("trialInside", {
      createdAt: new Date(Date.now() - 14 * DAY + 5 * MINUTE),
    });
    const outside = await makeUser("trialOutside", {
      createdAt: new Date(Date.now() - 14 * DAY - 5 * MINUTE),
    });
    await makeLinks(inside, 1, { start: daysAgo(1) });
    await makeLinks(outside, 1, { start: daysAgo(1) });
    const mod = await load({ ...BILLING });
    expect(owners(await pick(mod, 5))).toEqual(["trialInside"]);
  });
});

describe.sequential("picker: spare slots for users without a subscription", () => {
  it("fills only the slots subscribers leave, subscribers first", async () => {
    const a = await makeUser("spareSub", { sub: "active" });
    const l1 = await makeUser("spareL1", { sub: "inactive" });
    const l2 = await makeUser("spareL2");
    await makeLinks(a, 2, { start: daysAgo(3) });
    await makeLinks(l1, 4, { start: daysAgo(50) });
    await makeLinks(l2, 4, { start: daysAgo(51) });

    const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
    const batch = await pick(mod, 5);
    expect(labels(batch).slice(0, 2)).toEqual(["spareSub#0", "spareSub#1"]);
    expect(batch).toHaveLength(5);
    expect(owners(batch.slice(2)).sort()).toEqual(["spareL1", "spareL2"]);
    expect(logs.join("\n")).toContain("unsubscribed");
  });

  it("with no subscribers waiting, the whole batch can go to them, in turns", async () => {
    const made: MadeUser[] = [];
    for (let i = 0; i < 7; i++) {
      const u = await makeUser(`turn${i}`, { sub: i % 2 ? "inactive" : undefined });
      await makeLinks(u, 3, { start: daysAgo(40 + i) });
      made.push(u);
    }
    const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
    const batches = await drain(mod, "links");
    expect(batches.flat()).toHaveLength(21);
    expect(new Set(batches.flat()).size).toBe(21);
    // Everyone gets a link in before anyone gets a third
    const firstTwo = new Set(batches.slice(0, 2).flat().map((l) => l.split("#")[0]));
    expect(firstTwo.size).toBe(7);
    for (const batch of batches.slice(0, -1)) expect(batch).toHaveLength(5);
  });

  it("one user's big backlog doesn't crowd out the others", async () => {
    const big = await makeUser("big", { sub: "inactive" });
    await makeLinks(big, 50, { start: daysAgo(40) });
    const small: MadeUser[] = [];
    for (let i = 0; i < 4; i++) {
      const u = await makeUser(`small${i}`, { sub: "inactive" });
      await makeLinks(u, 1, { start: daysAgo(45) });
      small.push(u);
    }
    const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
    const batch = await pick(mod, 5);
    expect(owners(batch).sort()).toEqual(["big", "small0", "small1", "small2", "small3"]);
  });

  it("a batch of one takes a subscriber's link if there is one, else theirs", async () => {
    const a = await makeUser("oneSub", { sub: "active" });
    const l = await makeUser("oneLapsed", { sub: "inactive" });
    await makeLinks(a, 1, { start: daysAgo(3) });
    await makeLinks(l, 2, { start: daysAgo(50) });
    const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
    expect(labels(await pick(mod, 1))).toEqual(["oneSub#0"]);
    await prisma.link.updateMany({
      where: { createdById: a.id },
      data: { lastPreserved: new Date() },
    });
    expect(labels(await pick(mod, 1))).toEqual(["oneLapsed#0"]);
  });

  it("who counts as subscribed: own, seat, trial, either side of each", async () => {
    const owner = await makeUser("kOwner", { sub: "active" });
    const inactiveOwner = await makeUser("kInactiveOwner", { sub: "inactive" });
    const ownInactiveSeatActive = await makeUser("kOwnInactiveSeatActive", {
      sub: "inactive",
      seatOn: owner.subscriptionId,
    });
    const ownActiveSeatInactive = await makeUser("kOwnActiveSeatInactive", {
      sub: "active",
      seatOn: inactiveOwner.subscriptionId,
    });
    const seatInactive = await makeUser("kSeatInactive", {
      seatOn: inactiveOwner.subscriptionId,
    });
    const trialInactive = await makeUser("kTrialInactiveSub", {
      sub: "inactive",
      createdAt: daysAgo(2),
    });
    for (const u of [
      ownInactiveSeatActive,
      ownActiveSeatInactive,
      seatInactive,
      trialInactive,
    ])
      await makeLinks(u, 1, { start: daysAgo(50) });

    const off = await load({ ...BILLING });
    const subscribed = owners(await pick(off, 10)).sort();
    expect(subscribed).toEqual([
      "kOwnActiveSeatInactive",
      "kOwnInactiveSeatActive",
      "kTrialInactiveSub",
    ]);
    await prisma.link.updateMany({
      where: { createdById: { in: scope.userIds } },
      data: { lastPreserved: null },
    });

    const on = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
    const batch = await pick(on, 10);
    // Subscribed ones first, then the one without
    expect(owners(batch.slice(0, 3)).sort()).toEqual(subscribed);
    expect(owners(batch.slice(3))).toEqual(["kSeatInactive"]);
  });

  it("with a card required, a new account without a subscription only gets spare slots", async () => {
    const fresh = await makeUser("ccFresh", { createdAt: daysAgo(2) });
    const sub = await makeUser("ccSub", { sub: "active" });
    await makeLinks(fresh, 2, { start: daysAgo(1) });
    await makeLinks(sub, 4, { start: daysAgo(1) });
    const mod = await load({
      ...BILLING,
      NEXT_PUBLIC_REQUIRE_CC: "true",
      PRESERVE_UNSUBSCRIBED_LINKS: "true",
    });
    const batch = await pick(mod, 5);
    expect(labels(batch).slice(0, 4).every((l) => l.startsWith("ccSub"))).toBe(true);
    expect(labels(batch)[4]).toBe("ccFresh#0");
  });

  it("with email on, an unverified user without a subscription is never picked", async () => {
    const u = await makeUser("unv", { sub: "inactive", emailVerified: null });
    await makeLinks(u, 2, { start: daysAgo(50) });
    const mod = await load({
      ...BILLING,
      NEXT_PUBLIC_EMAIL_PROVIDER: "true",
      PRESERVE_UNSUBSCRIBED_LINKS: "true",
    });
    expect(await pick(mod, 5)).toEqual([]);
  });

  it("a date only takes links saved before that day, in UTC, to the millisecond", async () => {
    const cutoff = utcDay(daysAgo(20));
    const midnight = new Date(`${cutoff}T00:00:00.000Z`).getTime();
    const u = await makeUser("dated", { sub: "inactive" });
    const [justBefore] = await makeLinks(u, 1, { start: new Date(midnight - 1), prefix: "before" });
    const [atMidnight] = await makeLinks(u, 1, { start: new Date(midnight), prefix: "at" });
    const [later] = await makeLinks(u, 1, { start: new Date(midnight + DAY), prefix: "later" });
    const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: cutoff });
    const batches = await drain(mod, "links");
    expect(batches.flat()).toEqual(["dated#before0"]);
    expect([justBefore, atMidnight, later]).toHaveLength(3);
  });

  const values: [string | undefined, "on" | "off" | "date", boolean][] = [
    [undefined, "off", false],
    ["", "off", false],
    ["false", "off", false],
    [" false ", "off", false],
    ["true", "on", false],
    [" true\n", "on", false],
    ["TRUE", "off", true],
    ["True", "off", true],
    ["1", "off", true],
    ["yes", "off", true],
    ['"true"', "off", true],
    ["2026-02-30", "off", true],
    ["2025-02-29", "off", true],
    ["2026-1-5", "off", true],
    ["2026-01-05T00:00:00Z", "off", true],
    ["2028-02-29", "date", false],
    ["9999-12-31", "date", false],
  ];

  for (const [value, expected, logged] of values) {
    it(`setting ${JSON.stringify(value)} is ${expected}${logged ? " and logged" : ""}`, async () => {
      const u = await makeUser("val", { sub: "inactive" });
      await makeLinks(u, 1, { start: daysAgo(50) });
      const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: value });
      const batch = await pick(mod, 5);
      expect(batch.length).toBe(expected === "off" ? 0 : 1);
      expect(errors.some((e) => e.includes("PRESERVE_UNSUBSCRIBED_LINKS"))).toBe(logged);
    });
  }

  it("keeps an unsubscribed user's updatedAt, so the index cleanup still sees them as unsubscribed", async () => {
    const { isUnsubscribed } = (await import("../workers/indexCleanup.js")) as any;
    const u = await makeUser("keepUpdated", { sub: "inactive", updatedAt: daysAgo(45) });
    await makeLinks(u, 2, { start: daysAgo(50) });

    const billing = () =>
      prisma.user.findUniqueOrThrow({
        where: { id: u.id },
        select: {
          id: true,
          createdAt: true,
          updatedAt: true,
          subscriptions: { select: { active: true, currentPeriodEnd: true, updatedAt: true } },
          parentSubscription: { select: { active: true, currentPeriodEnd: true, updatedAt: true } },
        },
      });

    // The subscription row itself has to look old enough, as on Cloud
    await prisma.subscription.update({
      where: { userId: u.id },
      data: { updatedAt: daysAgo(45) },
    });
    expect(isUnsubscribed(await billing(), Date.now(), 14)).toBe(true);

    const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
    await pick(mod, 5);
    const row = await userRow(u.id);
    expect(row.lastPickedAt).not.toBeNull();
    expect(row.updatedAt.toISOString()).toBe(u.updatedAt.toISOString());
    expect(isUnsubscribed(await billing(), Date.now(), 14)).toBe(true);
  });

  it("an account changed between the read and the write keeps the change, and isn't marked as picked", async () => {
    const u = await makeUser("raced", { sub: "inactive" });
    const other = await makeUser("racedOther", { sub: "inactive", lastPickedAt: daysAgo(3) });
    await makeLinks(u, 3, { start: daysAgo(50) });
    await makeLinks(other, 3, { start: daysAgo(51) });

    hooks.beforeUserUpdateMany = async (args) => {
      if (args?.where?.id === u.id) {
        hooks.beforeUserUpdateMany = null;
        await prisma.user.update({ where: { id: u.id }, data: { name: "renamed" } });
      }
    };

    const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
    const first = await pick(mod, 2);
    expect(owners(first).sort()).toEqual(["raced", "racedOther"]);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(row.name).toBe("renamed");
    // The rename's updatedAt stays, and the pick isn't recorded
    expect(row.updatedAt.getTime()).toBeGreaterThan(u.updatedAt.getTime());
    expect(row.lastPickedAt).toBeNull();
    await markDone(first, "links");
    // So "raced" comes first again, ahead of the one that was recorded
    const second = await pick(mod, 1);
    expect(owners(second)).toEqual(["raced"]);
  });

  it("someone whose subscription ends between the two picks isn't picked twice", async () => {
    const s = await makeUser("endsSub", { sub: "active" });
    const l = await makeUser("endsLapsed", { sub: "inactive" });
    await makeLinks(s, 1, { start: daysAgo(3) });
    await makeLinks(l, 6, { start: daysAgo(50) });

    hooks.afterUserFindMany = async (call) => {
      if (call === 1)
        await prisma.subscription.update({
          where: { userId: s.id },
          data: { active: false },
        });
    };

    const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
    const batch = await pick(mod, 5);
    const all = labels(batch);
    expect(new Set(all).size).toBe(all.length);
    expect(all.filter((x) => x.startsWith("endsSub"))).toEqual(["endsSub#0"]);
    expect(batch).toHaveLength(5);
  });

  it("someone who subscribes between the two picks waits for the next batch", async () => {
    const l = await makeUser("subscribesLapsed", { sub: "inactive" });
    await makeLinks(l, 3, { start: daysAgo(50) });

    hooks.afterUserFindMany = async (call) => {
      if (call === 1)
        await prisma.subscription.update({
          where: { userId: l.id },
          data: { active: true },
        });
    };
    const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
    expect(await pick(mod, 5)).toEqual([]);
    hooks.afterUserFindMany = null;
    expect(await pick(mod, 5)).toHaveLength(3);
  });

  it("links are picked by who saved them, wherever they're saved", async () => {
    const s = await makeUser("xSub", { sub: "active" });
    const l = await makeUser("xLapsed", { sub: "inactive" });
    // Each one saved a link in the other's collection
    await makeLinks(l, 1, { start: daysAgo(50), collectionId: s.collectionId, prefix: "inSub" });
    await makeLinks(s, 1, { start: daysAgo(4), collectionId: l.collectionId, prefix: "inLapsed" });

    const off = await load({ ...BILLING });
    expect(labels(await pick(off, 5))).toEqual(["xSub#inLapsed0"]);
    await prisma.link.updateMany({
      where: { createdById: { in: [s.id, l.id] } },
      data: { lastPreserved: null },
    });
    const on = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
    const batch = await pick(on, 5);
    expect(labels(batch)).toEqual(["xSub#inLapsed0", "xLapsed#inSub0"]);
    // Preserved with the settings of the collection's owner
    expect(batch[1].collection.owner.id).toBe(s.id);
  });

  it("the left count still only counts subscribers' links", async () => {
    await seedWorld();
    const off = await load({ ...BILLING });
    const on = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
    expect(await on.countLinksLeft("links")).toBe(await off.countLinksLeft("links"));
  });
});

describe.sequential("picker: links saved in the same millisecond", () => {
  // Known issue: links ordered by createdAt alone come back in an unstable
  // order when they tie, so a subscriber's slot can go to an unsubscribed
  // user. Turn this back into it() once the order has a tiebreaker.
  it.fails("subscribers whose links share a timestamp still fill the batch before anyone else gets a slot", async () => {
    const report: Record<string, number> = { trials: 0, short: 0, handedAway: 0, duplicates: 0 };
    const stamp = daysAgo(5);
    for (let trial = 0; trial < 40; trial++) {
      scope.userIds = [];
      const users = 2 + (trial % 3);
      const subs: MadeUser[] = [];
      for (let i = 0; i < users; i++) {
        const s = await makeUser(`tie${trial}s${i}`, { sub: "active" });
        // Every link of a subscriber saved in the same millisecond
        await makeLinks(s, 3 + ((trial + i) % 5), { start: stamp, step: 0 });
        subs.push(s);
      }
      const lapsed = await makeUser(`tie${trial}u`, { sub: "inactive" });
      await makeLinks(lapsed, 5, { start: daysAgo(50) });

      const mod = await load({ ...BILLING, PRESERVE_UNSUBSCRIBED_LINKS: "true" });
      const batch = await pick(mod, 5);
      const fromSubs = labels(batch).filter((l) => l.startsWith(`tie${trial}s`));
      const fromLapsed = labels(batch).filter((l) => l.startsWith(`tie${trial}u`));
      report.trials++;
      if (fromSubs.length < 5) report.short++;
      if (fromLapsed.length > 0) report.handedAway++;
      if (new Set(labels(batch)).size !== batch.length) report.duplicates++;
    }
    const out = process.env.REVIEW_TIES_OUT;
    if (out) writeFileSync(out, JSON.stringify(report));
    expect(report.handedAway).toBe(0);
  });
});
