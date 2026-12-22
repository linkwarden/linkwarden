import type { IncomingHttpHeaders } from "http";
import { getIP } from "better-auth/api";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from ".";
import { isAuthRateLimitEnabled } from "./config";

// Better Auth limits its own sign-in routes to 3 attempts per 10 seconds for
// each client address. Passwords are also checked outside them, by
// POST /api/v1/session (the apps and API clients) and the password prompts in
// the settings, so those get the same limit here, telling clients apart the
// same way and with the same off switch (DISABLE_AUTH_RATE_LIMIT).

const WINDOW_MS = 10 * 1000;
const MAX_ATTEMPTS = 3;
const MAX_ENTRIES = 100000;

const attempts = new Map<string, { count: number; lastRequest: number }>();

// Like Better Auth's own store, a full one drops what has expired, then the oldest entries
function forgetOldAttempts(now: number) {
  if (attempts.size < MAX_ENTRIES) return;

  attempts.forEach((entry, key) => {
    if (now - entry.lastRequest >= WINDOW_MS) attempts.delete(key);
  });

  let overflow = attempts.size - MAX_ENTRIES + 1;

  attempts.forEach((_, key) => {
    if (overflow <= 0) return;
    attempts.delete(key);
    overflow -= 1;
  });
}

export type AttemptLimit =
  | { allowed: true }
  | { allowed: false; retryAfter: number; message: string };

// Counts the attempt the way Better Auth does: one after a quiet window starts
// a new count, and the limit holds until a window has passed since the last one
export function limitPasswordAttempts(
  headers: IncomingHttpHeaders,
  scope: string
): AttemptLimit {
  if (!isAuthRateLimitEnabled()) return { allowed: true };

  // Without an address it can trust, Better Auth puts every client in one bucket
  const ip = getIP(fromNodeHeaders(headers), auth.options) ?? "no-trusted-ip";
  const key = `${ip}|${scope}`;
  const now = Date.now();

  forgetOldAttempts(now);

  const entry = attempts.get(key);

  if (!entry || now - entry.lastRequest >= WINDOW_MS) {
    attempts.set(key, { count: 1, lastRequest: now });
    return { allowed: true };
  }

  if (entry.count >= MAX_ATTEMPTS) {
    const retryAfter = Math.max(
      Math.ceil((entry.lastRequest + WINDOW_MS - now) / 1000),
      1
    );

    return {
      allowed: false,
      retryAfter,
      message: `Too many attempts. Please try again in ${retryAfter} second${
        retryAfter === 1 ? "" : "s"
      }.`,
    };
  }

  entry.count += 1;
  entry.lastRequest = now;

  return { allowed: true };
}
