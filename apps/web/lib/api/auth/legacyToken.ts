import { hkdfSync, randomUUID } from "crypto";
import { EncryptJWT, jwtDecrypt } from "jose";
import {
  getAuthSecret,
  getLegacyAuthSecrets,
  shouldUseSecureCookies,
} from "./config";

// API keys, app sessions and the web sessions from before Better Auth are
// NextAuth v4 JWTs (encrypted with a key derived from the auth secret), so
// they're issued and read here the same way NextAuth did

export type LegacyToken = {
  id: number;
  iat: number;
  exp: number;
  jti: string;
  // Only web sessions have these
  sessionId?: string;
  sessionVersion?: number;
  [key: string]: unknown;
};

const DEFAULT_MAX_AGE = 30 * 24 * 60 * 60;

export const LEGACY_SESSION_COOKIE = "next-auth.session-token";

function getEncryptionKey(secret: string) {
  return new Uint8Array(
    hkdfSync("sha256", secret, "", "NextAuth.js Generated Encryption Key", 32)
  );
}

// Like NextAuth, iat, exp and jti are always set here, whatever the token says
export async function encodeLegacyToken({
  token,
  maxAge = DEFAULT_MAX_AGE,
  secret = getAuthSecret(),
}: {
  token: Record<string, unknown>;
  maxAge?: number;
  secret?: string;
}) {
  if (!secret)
    throw new Error("The auth secret (BETTER_AUTH_SECRET) is not set.");

  const now = Math.floor(Date.now() / 1000);

  return await new EncryptJWT(token)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuedAt(now)
    .setExpirationTime(now + maxAge)
    .setJti(randomUUID())
    .encrypt(getEncryptionKey(secret));
}

export async function decodeLegacyToken(
  token: string | undefined | null
): Promise<LegacyToken | null> {
  if (!token) return null;

  for (const secret of getLegacyAuthSecrets()) {
    try {
      const { payload } = await jwtDecrypt(token, getEncryptionKey(secret), {
        clockTolerance: 15,
      });

      return payload as LegacyToken;
    } catch {}
  }

  return null;
}

// NextAuth split sessions over 4KB into numbered chunks (name.0, name.1, ...)
function readChunkedCookie(
  cookies: Partial<Record<string, string>>,
  name: string
) {
  if (cookies[name]) return cookies[name];

  const chunks = Object.keys(cookies)
    .filter((key) => key.startsWith(`${name}.`))
    .map((key) => ({
      index: Number(key.slice(name.length + 1)),
      value: cookies[key] as string,
    }))
    .filter(({ index }) => Number.isInteger(index) && index >= 0)
    .sort((a, b) => a.index - b.index);

  return chunks.length ? chunks.map(({ value }) => value).join("") : undefined;
}

export function getLegacySessionCookieNames() {
  // The configured scheme decides the name NextAuth used, but the mobile app
  // picks one from the page's own scheme, so the other name is read as well
  const secure = `__Secure-${LEGACY_SESSION_COOKIE}`;

  return shouldUseSecureCookies()
    ? [secure, LEGACY_SESSION_COOKIE]
    : [LEGACY_SESSION_COOKIE, secure];
}

export function readLegacySessionCookie(
  cookies: Partial<Record<string, string>>
) {
  for (const name of getLegacySessionCookieNames()) {
    const value = readChunkedCookie(cookies, name);

    if (value) return value;
  }

  return undefined;
}

export function hasLegacySessionCookie(
  cookies: Partial<Record<string, string>>
) {
  return Object.keys(cookies).some((name) =>
    getLegacySessionCookieNames().some(
      (legacyName) => name === legacyName || name.startsWith(`${legacyName}.`)
    )
  );
}

// Clears every legacy session cookie the browser sent, chunks included
export function expireLegacySessionCookies(
  cookies: Partial<Record<string, string>>
) {
  return Object.keys(cookies)
    .filter((name) =>
      getLegacySessionCookieNames().some(
        (legacyName) => name === legacyName || name.startsWith(`${legacyName}.`)
      )
    )
    .map(
      (name) =>
        `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${
          name.startsWith("__Secure-") ? "; Secure" : ""
        }`
    );
}

export function getBearerToken(authorization: string | undefined | null) {
  if (authorization?.split(" ")[0] !== "Bearer") return undefined;

  try {
    return decodeURIComponent(authorization.split(" ")[1] ?? "") || undefined;
  } catch {
    return undefined;
  }
}
