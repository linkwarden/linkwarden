import { prisma } from "@linkwarden/prisma";
import { LinkRequestQuery, Order, Sort } from "@linkwarden/types/global";
import getAccessibleCollectionIds from "@/lib/api/getAccessibleCollectionIds";

export default async function getLink(userId: number, query: LinkRequestQuery) {
  if (process.env.DISABLE_DEPRECATED_ROUTES === "true")
    return {
      response:
        "This route is deprecated, please use the new /api/v1/search route instead, for more info please refer to the api documentation.",
      status: 400,
    };

  const POSTGRES_IS_ENABLED =
    process.env.DATABASE_URL?.startsWith("postgresql");

  const { accessibleCollectionIds, visibleCollectionIds, memberCollectionIds } =
    await getAccessibleCollectionIds(userId);

  let order: Order[] = [{ id: "desc" }];
  if (query.sort === Sort.DateNewestFirst) order = [{ id: "desc" }];
  else if (query.sort === Sort.DateOldestFirst) order = [{ id: "asc" }];
  else if (query.sort === Sort.NameAZ) order = [{ name: "asc" }];
  else if (query.sort === Sort.NameZA) order = [{ name: "desc" }];
  // A link's order only places it against the others in its own collection, so the
  // custom order means something only when one collection is being listed. Anything
  // wider falls through to newest first.
  else if (query.sort === Sort.Custom && query.collectionId)
    order = [{ collectionOrder: "desc" }, { id: "desc" }];

  const searchConditions = [];

  if (query.searchQueryString) {
    searchConditions.push({
      name: {
        contains: query.searchQueryString,
        mode: POSTGRES_IS_ENABLED ? "insensitive" : undefined,
      },
    });

    searchConditions.push({
      url: {
        contains: query.searchQueryString,
        mode: POSTGRES_IS_ENABLED ? "insensitive" : undefined,
      },
    });

    searchConditions.push({
      description: {
        contains: query.searchQueryString,
        mode: POSTGRES_IS_ENABLED ? "insensitive" : undefined,
      },
    });

    searchConditions.push({
      tags: {
        some: {
          name: {
            contains: query.searchQueryString,
            mode: POSTGRES_IS_ENABLED ? "insensitive" : undefined,
          },
          OR: [
            { ownerId: userId },
            {
              links: {
                some: {
                  collectionId: { in: memberCollectionIds },
                },
              },
            },
          ],
        },
      },
    });
  }

  const tagCondition = [];

  if (query.tagId) {
    tagCondition.push({
      tags: {
        some: {
          id: query.tagId,
        },
      },
    });
  }

  const collectionCondition = [];

  if (query.collectionId) {
    collectionCondition.push({
      collection: {
        id: query.collectionId,
      },
    });
  }

  const links = await prisma.link.findMany({
    take: Number(process.env.PAGINATION_TAKE_COUNT) || 50,
    skip: query.cursor ? 1 : undefined,
    cursor: query.cursor ? { id: query.cursor } : undefined,
    where: {
      AND: [
        {
          // A hidden collection's links only show in the collection itself
          collectionId: {
            in: query.collectionId
              ? accessibleCollectionIds
              : visibleCollectionIds,
          },
        },
        ...collectionCondition,
        {
          OR: [
            ...tagCondition,
            {
              [query.searchQueryString ? "OR" : "AND"]: [
                {
                  pinnedBy: query.pinnedOnly
                    ? { some: { id: userId } }
                    : undefined,
                },
                ...searchConditions,
              ],
            },
          ],
        },
      ],
    },
    include: {
      tags: true,
      collection: true,
      pinnedBy: {
        where: { id: userId },
        select: { id: true },
      },
    },
    orderBy: order,
  });

  return { response: links, status: 200 };
}
