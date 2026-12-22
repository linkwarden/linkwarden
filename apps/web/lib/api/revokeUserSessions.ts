import { prisma } from "@linkwarden/prisma";

// Signs the user out everywhere: web sessions (except keepSessionId, the one
// that asked for it) end, NextAuth web sessions issued before the version bump
// stop working, and every access token (app sessions included) is revoked
export default async function revokeUserSessions(
  userId: number,
  keepSessionId?: string
) {
  await prisma.$transaction([
    prisma.session.deleteMany({
      where: {
        userId,
        ...(keepSessionId ? { id: { not: keepSessionId } } : {}),
      },
    }),
    prisma.user.update({
      where: {
        id: userId,
      },
      data: {
        sessionVersion: {
          increment: 1,
        },
      },
    }),
    prisma.accessToken.updateMany({
      where: {
        userId,
        revoked: false,
      },
      data: {
        revoked: true,
      },
    }),
  ]);
}
