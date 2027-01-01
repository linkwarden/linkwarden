import { prisma } from "@linkwarden/prisma";

// Saved Links keep their trailing slashes, so match the address both with and
// without one (and with or without a `www.` host prefix).
export function getDuplicateLinkUrlVariants(address: string) {
  const url = address.trim().replace(/\/+$/, "");
  const hasWwwPrefix = url.includes(`://www.`);
  const urlWithoutWww = hasWwwPrefix ? url.replace(`://www.`, "://") : url;
  const urlWithWww = hasWwwPrefix ? url : url.replace("://", `://www.`);

  return Array.from(
    new Set(
      [urlWithWww, urlWithoutWww].flatMap((candidate) => [
        candidate,
        `${candidate}/`,
      ])
    )
  );
}

export default async function findDuplicateLink(
  userId: number,
  address: string
) {
  return prisma.link.findFirst({
    where: {
      OR: getDuplicateLinkUrlVariants(address).map((url) => ({ url })),
      collection: {
        ownerId: userId,
      },
    },
  });
}
