import type { IncomingHttpHeaders } from "http";
import { fromNodeHeaders } from "better-auth/node";
import { parseCookies } from "better-auth/cookies";
import { auth } from "@/lib/api/auth";
import {
  decodeLegacyToken,
  getBearerToken,
  readLegacySessionCookie,
} from "@/lib/api/auth/legacyToken";

export type AuthToken = {
  // The user's id
  id: number;
  // Expiry, in seconds
  exp: number;
  // "session" is a Better Auth web session, already checked against the
  // database. "legacy" is an API key, an app session, or a NextAuth web session
  // from before Better Auth, which callers still check with isTokenRevoked
  source: "session" | "legacy";
  // Better Auth sessions
  sessionRowId?: string;
  // API keys and app sessions
  jti?: string;
  iat?: number;
  // NextAuth web sessions
  sessionId?: string;
  sessionVersion?: number;
};

type AuthRequest = {
  headers: IncomingHttpHeaders;
  cookies?: Partial<Record<string, string>>;
};

const getCookies = (req: AuthRequest) =>
  req.cookies ??
  (Object.fromEntries(parseCookies(req.headers.cookie ?? "")) as Record<
    string,
    string
  >);

async function fromLegacyToken(token: string | undefined) {
  const decoded = await decodeLegacyToken(token);

  if (!decoded?.id) return null;

  return { ...decoded, source: "legacy" } as AuthToken;
}

// A stale cookie (e.g. one sitting in a mobile client's native cookie jar)
// shouldn't outrank the Bearer token an API client explicitly sends, so a
// request with one is resolved from it alone
export default async function getTokenFromRequest(
  req: AuthRequest
): Promise<AuthToken | null> {
  const authorization = req.headers.authorization;

  if (authorization?.startsWith("Bearer "))
    return fromLegacyToken(getBearerToken(authorization));

  const session = await auth.api
    .getSession({
      headers: fromNodeHeaders(req.headers),
      query: { disableRefresh: true },
    })
    .catch((error) => {
      console.error("Could not read the session:", error);
      return null;
    });

  if (session)
    return {
      id: Number(session.user.id),
      exp: Math.floor(new Date(session.session.expiresAt).getTime() / 1000),
      source: "session",
      sessionRowId: session.session.id,
    };

  return fromLegacyToken(readLegacySessionCookie(getCookies(req)));
}
