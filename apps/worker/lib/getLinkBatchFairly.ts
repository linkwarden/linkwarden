import { prisma } from "@linkwarden/prisma";
import { Prisma } from "@linkwarden/prisma/client";

type PickLinksOptions = {
  maxBatchLinks: number;
  mode: "links" | "tags";
};

const TRIAL_PERIOD_DAYS = process.env.NEXT_PUBLIC_TRIAL_PERIOD_DAYS || 14;
const REQUIRE_CC = process.env.NEXT_PUBLIC_REQUIRE_CC === "true";

// With billing on, PRESERVE_UNSUBSCRIBED_LINKS gives the spare slots of a
// preservation batch, the ones left once everyone with a subscription or trial
// got theirs, to the links of users without one. "true" takes all of their
// links, a date (YYYY-MM-DD, in UTC) only the ones saved before that day.
// Their links still aren't AI tagged or indexed.
const parseUnsubscribedLinks = (value?: string): Date | boolean => {
  const setting = value?.trim() ?? "";

  if (setting === "" || setting === "false") return false;
  if (setting === "true") return true;

  if (/^\d{4}-\d{2}-\d{2}$/.test(setting)) {
    const date = new Date(`${setting}T00:00:00.000Z`);

    // Turns down days that don't exist, such as 2026-02-30
    if (!isNaN(date.getTime()) && date.toISOString().startsWith(setting))
      return date;
  }

  console.error(
    "\x1b[34m%s\x1b[0m",
    `PRESERVE_UNSUBSCRIBED_LINKS has to be "true" or a date such as 2026-01-31, so the links of unsubscribed users are left alone: ${value}`
  );

  return false;
};

const UNSUBSCRIBED_LINKS = parseUnsubscribedLinks(
  process.env.PRESERVE_UNSUBSCRIBED_LINKS
);

const trialStart = (now: Date) =>
  new Date(now.getTime() - Number(TRIAL_PERIOD_DAYS) * 86400000);

const emailWhere = (): Prisma.UserWhereInput =>
  process.env.NEXT_PUBLIC_EMAIL_PROVIDER === "true"
    ? {
        emailVerified: { not: null },
      }
    : {};

// The links a batch is picked from, before narrowing them down to the users
// below.
const linkWhere = (mode: PickLinksOptions["mode"]): Prisma.LinkWhereInput =>
  mode === "tags"
    ? {
        url: { not: null },
        type: "url",
        lastPreserved: { not: null },
        aiTagged: false,
        collection: {
          is: {
            owner: {
              is: {
                aiTaggingMethod: { not: "DISABLED" },
              },
            },
          },
        },
      }
    : {
        OR: [
          { url: { not: null } },
          // An HTML file uploaded as its own Link, for its reader view
          { type: "monolith", monolith: { endsWith: ".html" } },
        ],
        lastPreserved: null,
      };

// Having a subscription or trial, with billing on
const subscribedWhere = (now: Date): Prisma.UserWhereInput => ({
  OR: [
    { subscriptions: { is: { active: true } } },
    { parentSubscription: { is: { active: true } } },
    ...(REQUIRE_CC
      ? []
      : [
          {
            createdAt: {
              gte: trialStart(now),
            },
          },
        ]),
  ],
});

// The users whose links get picked: with billing on, ones with a subscription
// or trial, and with email on, ones who verified their email.
const userWhere = (now = new Date()): Prisma.UserWhereInput => ({
  ...(process.env.STRIPE_SECRET_KEY ? subscribedWhere(now) : {}),
  ...emailWhere(),
});

// With billing on, the users userWhere leaves out for having no subscription
// or trial, still only ones who verified their email with email on.
const unsubscribedUserWhere = (now: Date): Prisma.UserWhereInput => ({
  NOT: subscribedWhere(now),
  ...emailWhere(),
});

// How many links are left for the worker running in `mode`, counting only the
// ones getLinkBatchFairly is going to pick.
export const countLinksLeft = (mode: PickLinksOptions["mode"]) =>
  prisma.link.count({
    where: {
      ...linkWhere(mode),
      createdBy: { is: userWhere() },
    },
  });

// Picks up to `maxLinks` links, taking turns between the users who match
// `users` and saved links that match `links`, the ones picked longest ago
// first. Gives the links in the order they were picked, and the users they
// belong to with the `updatedAt` read along with them.
async function pickInTurns({
  users: usersWhere,
  links: baseLinkWhere,
  orderBy: userLinksOrderBy,
  maxLinks: maxBatchLinks,
}: {
  users: Prisma.UserWhereInput;
  links: Prisma.LinkWhereInput;
  orderBy: Prisma.LinkOrderByWithRelationInput[];
  maxLinks: number;
}): Promise<{
  linkIds: number[];
  userIds: number[];
  updatedAt: Map<number, Date>;
}> {
  const users = await prisma.user.findMany({
    where: {
      createdLinks: {
        some: {
          ...baseLinkWhere,
        },
      },
      ...usersWhere,
    },
    orderBy: [{ lastPickedAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
    select: { id: true, lastPickedAt: true, updatedAt: true },
    take: maxBatchLinks,
  });

  if (users.length === 0)
    return { linkIds: [], userIds: [], updatedAt: new Map() };

  const linkUserMap = new Map<number, number>();

  for (const user of users) {
    const userLinks = await prisma.link.findMany({
      where: { createdBy: { id: user.id }, ...baseLinkWhere },
      orderBy: userLinksOrderBy,
      take: maxBatchLinks,
      select: { id: true },
    });

    linkUserMap.set(user.id, userLinks.length);
  }

  const uniqueUsersWithLinks = Array.from(linkUserMap.entries())
    .filter(([, count]) => count > 0)
    .map(([userId]) => userId);

  // Pick one `linksPerUser` from the `linkUserMap` recursively until we reach the `maxBatchLinks` OR run out of links
  const linksPerUser = Math.max(1, Math.floor(maxBatchLinks / users.length));

  const nextOffset = new Map<number, number>();
  users.forEach((u) => nextOffset.set(u.id, 0));

  const picked = new Set<number>();

  while (picked.size < maxBatchLinks) {
    let addedThisRound = 0;

    for (const { id: userId } of users) {
      if (picked.size >= maxBatchLinks) break;

      const remaining = maxBatchLinks - picked.size;
      const toTake = Math.min(linksPerUser, remaining);
      if (toTake <= 0) break;

      const skip = nextOffset.get(userId) ?? 0;

      const userLinks = await prisma.link.findMany({
        where: { ...baseLinkWhere, createdBy: { id: userId } },
        orderBy: userLinksOrderBy,
        skip,
        take: toTake,
        select: { id: true },
      });

      if (userLinks.length === 0) continue; // this user ran out

      nextOffset.set(userId, skip + userLinks.length);

      for (const { id } of userLinks) {
        if (picked.size >= maxBatchLinks) break;
        if (!picked.has(id)) {
          picked.add(id);
          addedThisRound++;
        }
      }
    }

    // Nobody contributed anything — avoid infinite loop
    if (addedThisRound === 0) break;
  }

  return {
    linkIds: Array.from(picked),
    userIds: uniqueUsersWithLinks,
    updatedAt: new Map(users.map((user) => [user.id, user.updatedAt])),
  };
}

export default async function getLinkBatchFairly({
  maxBatchLinks,
  mode,
}: PickLinksOptions) {
  if (maxBatchLinks <= 0) return [];

  // One moment for both kinds of users, so nobody is counted as both
  const now = new Date();

  const baseLinkWhere = linkWhere(mode);

  const userLinksOrderBy: Prisma.LinkOrderByWithRelationInput[] =
    mode === "tags"
      ? [{ lastPreserved: "desc" }, { id: "desc" }]
      : [{ createdAt: "desc" }];

  const subscribed = await pickInTurns({
    users: userWhere(now),
    links: baseLinkWhere,
    orderBy: userLinksOrderBy,
    maxLinks: maxBatchLinks,
  });

  const unsubscribed =
    mode === "links" &&
    UNSUBSCRIBED_LINKS &&
    process.env.STRIPE_SECRET_KEY &&
    subscribed.linkIds.length < maxBatchLinks
      ? await pickInTurns({
          users: {
            ...unsubscribedUserWhere(now),
            // In case a subscription ended since the first pick
            id: { notIn: subscribed.userIds },
          },
          links: {
            ...baseLinkWhere,
            ...(UNSUBSCRIBED_LINKS instanceof Date
              ? { createdAt: { lt: UNSUBSCRIBED_LINKS } }
              : {}),
          },
          orderBy: userLinksOrderBy,
          maxLinks: maxBatchLinks - subscribed.linkIds.length,
        })
      : { linkIds: [], userIds: [], updatedAt: new Map<number, Date>() };

  const pickedIds = [...subscribed.linkIds, ...unsubscribed.linkIds];

  if (pickedIds.length === 0) return [];

  const batch = await prisma.link.findMany({
    where: { id: { in: pickedIds } },
    include: {
      collection: { include: { owner: true } },
      tags: true,
    },
  });

  if (subscribed.userIds.length > 0)
    await prisma.user.updateMany({
      where: { id: { in: subscribed.userIds } },
      data: { lastPickedAt: now },
    });

  // Keeping the `updatedAt` they have, which Prisma would move otherwise. The
  // index cleanup reads a recent `updatedAt` as a possible change of
  // subscription, and would leave these users' links in the index for another
  // 30 days. An account that changed since it was read is left as it is.
  for (const id of unsubscribed.userIds) {
    const updatedAt = unsubscribed.updatedAt.get(id);

    await prisma.user.updateMany({
      where: { id, updatedAt },
      data: { lastPickedAt: now, updatedAt },
    });
  }

  const order = new Map<number, number>();
  pickedIds.forEach((id, i) => order.set(id, i));
  batch.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

  const pickedUserIds = [...subscribed.userIds, ...unsubscribed.userIds];

  console.log(
    "\x1b[34m%s\x1b[0m",
    `${mode === "tags" ? "Auto-tagging" : "Processing"} ${batch.length} ${
      batch.length > 1 ? "links" : "link"
    } for the following ${
      pickedUserIds.length > 1 ? "userIds" : "userId"
    }: ${pickedUserIds.join(", ")}${
      unsubscribed.userIds.length > 0
        ? ` (${unsubscribed.linkIds.length} spare ${
            unsubscribed.linkIds.length > 1 ? "slots" : "slot"
          } for unsubscribed ${
            unsubscribed.userIds.length > 1 ? "userIds" : "userId"
          } ${unsubscribed.userIds.join(", ")})`
        : ""
    }`
  );

  return batch;
}
