import { prisma } from "@linkwarden/prisma";
import isTokenRevoked from "@/lib/api/isTokenRevoked";
import {
  LegacyToken,
  decodeLegacyToken,
  readLegacySessionCookie,
} from "./legacyToken";

// Reads a NextAuth session cookie, from a web session that started before
// Better Auth, or an app session the mobile app puts in its web views
export async function getLegacyCookieSession(
  cookies: Partial<Record<string, string>>
): Promise<LegacyToken | null> {
  const token = await decodeLegacyToken(readLegacySessionCookie(cookies));

  if (!token?.id || token.exp < Date.now() / 1000) return null;

  if (await isTokenRevoked(token)) return null;

  return token;
}

// Signing out keeps a legacy web session from working again, like NextAuth's signOut event did
export async function revokeLegacySession(token: LegacyToken) {
  if (!token.sessionId) return;

  await prisma.accessToken.upsert({
    where: {
      token: token.sessionId,
    },
    update: {
      revoked: true,
    },
    create: {
      name: "Web Session",
      userId: token.id,
      token: token.sessionId,
      isSession: true,
      revoked: true,
      expires: new Date(token.exp * 1000),
    },
  });
}
