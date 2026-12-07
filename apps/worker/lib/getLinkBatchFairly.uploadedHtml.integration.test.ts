import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@linkwarden/prisma";
import type * as GetLinkBatchFairly from "./getLinkBatchFairly";

// Which links without an address the preservation worker picks, against a real
// database (DATABASE_URL)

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

const unique = () =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

const load = async () => {
  vi.resetModules();
  return (await import(
    "./getLinkBatchFairly.js"
  )) as unknown as typeof GetLinkBatchFairly;
};

beforeAll(async () => {
  await import("dotenv/config");
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL must be set to run these tests.");
  for (const key of [
    "STRIPE_SECRET_KEY",
    "NEXT_PUBLIC_EMAIL_PROVIDER",
    "PRESERVE_UNSUBSCRIBED_LINKS",
  ])
    delete process.env[key];
});

afterAll(async () => {
  for (const id of scope.userIds)
    await prisma.user.delete({ where: { id } }).catch(() => {});
});

const setup = async () => {
  const user = await prisma.user.create({
    data: {
      username: `batch-html-${unique()}`,
      email: `batch-html-${unique()}@example.com`,
      emailVerified: new Date(),
    },
  });
  scope.userIds.push(user.id);

  const collection = await prisma.collection.create({
    data: { name: "Batch html test", ownerId: user.id, createdById: user.id },
  });

  const link = async (data: Record<string, unknown>) => {
    const created = await prisma.link.create({
      data: {
        name: "Batch html link",
        collectionId: collection.id,
        createdById: user.id,
        collectionOrder: 1,
        ...data,
      },
    });
    scope.linkIds.push(created.id);
    return created.id;
  };

  return { user, collection, link };
};

const pickAll = async () => {
  const { default: getLinkBatchFairly } = await load();
  return (await getLinkBatchFairly({ maxBatchLinks: 50, mode: "links" })).map(
    (link) => link.id
  );
};

describe("getLinkBatchFairly, links without an address", () => {
  it("picks saved addresses and leaves uploaded PDFs and images alone", async () => {
    const { collection, link } = await setup();

    const address = await link({ url: "https://example.com/a" });
    const pdf = await link({
      type: "pdf",
      pdf: `archives/${collection.id}/1.pdf`,
      preview: "unavailable",
    });
    const image = await link({
      type: "image",
      image: `archives/${collection.id}/1.png`,
    });
    const preserved = await link({
      url: "https://example.com/b",
      lastPreserved: new Date(),
    });

    const picked = await pickAll();

    expect(picked).toContain(address);
    expect(picked).not.toContain(pdf);
    expect(picked).not.toContain(image);
    expect(picked).not.toContain(preserved);
  });

  it("never picks a link without an address or an uploaded webpage", async () => {
    const { link } = await setup();

    const empty = await link({});
    const urlType = await link({ type: "url" });
    const monolithType = await link({ type: "monolith" });
    const unavailable = await link({
      type: "monolith",
      monolith: "unavailable",
    });

    const picked = await pickAll();

    for (const id of [empty, urlType, monolithType, unavailable])
      expect(picked).not.toContain(id);
  });
});

describe("getLinkBatchFairly, uploaded HTML files", () => {
  it("picks an uploaded HTML file for its reader view, once", async () => {
    const { collection, link } = await setup();

    const waiting = await link({
      type: "monolith",
      monolith: `archives/${collection.id}/1.html`,
    });
    const done = await link({
      type: "monolith",
      monolith: `archives/${collection.id}/2.html`,
      lastPreserved: new Date(),
    });

    const picked = await pickAll();
    expect(picked).toContain(waiting);
    expect(picked).not.toContain(done);
  });

  it("counts it among the links left", async () => {
    const { collection, link } = await setup();
    const { countLinksLeft } = await load();

    const before = await countLinksLeft("links");
    await link({
      type: "monolith",
      monolith: `archives/${collection.id}/3.html`,
    });
    await link({ type: "monolith" });

    expect(await countLinksLeft("links")).toBe(before + 1);
  });

  it("leaves it out of AI tagging, which needs an address", async () => {
    const { collection, link } = await setup();
    const { default: getLinkBatchFairly } = await load();

    const file = await link({
      type: "monolith",
      monolith: `archives/${collection.id}/4.html`,
      lastPreserved: new Date(),
      aiTagged: false,
    });

    const picked = (
      await getLinkBatchFairly({ maxBatchLinks: 50, mode: "tags" })
    ).map((l) => l.id);
    expect(picked).not.toContain(file);
  });
});
