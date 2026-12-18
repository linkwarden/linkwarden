export const AUTH_BASE_PATH = "/api/v1/auth";

export const SESSION_MAX_AGE = 30 * 24 * 60 * 60; // 30 days

// AUTH_SECRET is the documented name, NEXTAUTH_SECRET from older setups still works
export function getAuthSecret() {
  return process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET || undefined;
}

// Older tokens can be encrypted with either one, so reading tries both
export function getLegacyAuthSecrets() {
  return Array.from(
    new Set(
      [process.env.AUTH_SECRET, process.env.NEXTAUTH_SECRET].filter(
        (secret): secret is string => !!secret
      )
    )
  );
}

function getConfiguredAuthUrl() {
  return process.env.AUTH_URL || process.env.NEXTAUTH_URL || undefined;
}

// NEXTAUTH_URL ended in /api/v1/auth while AUTH_URL is just the
// instance's address, so either one only decides the origin
export function getAuthOrigin() {
  const url = getConfiguredAuthUrl();

  if (!url) return undefined;

  try {
    const { protocol, origin } = new URL(url);

    return protocol === "http:" || protocol === "https:" ? origin : undefined;
  } catch {
    return undefined;
  }
}

// Same rule NextAuth followed, so plain http instances keep cookies that work over http
export function shouldUseSecureCookies() {
  return getConfiguredAuthUrl()?.startsWith("https://") ?? !!process.env.VERCEL;
}

// Better Auth's own default (on in production), which DISABLE_AUTH_RATE_LIMIT
// turns off, for when the client addresses it sees can't be told apart
export function isAuthRateLimitEnabled() {
  return (
    process.env.NODE_ENV === "production" &&
    process.env.DISABLE_AUTH_RATE_LIMIT !== "true"
  );
}
