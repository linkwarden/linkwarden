import { createHash, randomBytes, timingSafeEqual } from "crypto";
import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import {
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import { deleteSessionCookie, parseCookies } from "better-auth/cookies";
import * as z from "zod";
import { prisma } from "@linkwarden/prisma";
import verifySubscription from "@/lib/api/billing/verifySubscription";
import { parseAppleSignupName } from "@/lib/api/apple";
import { getAuthSecret, shouldUseSecureCookies } from "../config";
import {
  expireLegacySessionCookies,
  hasLegacySessionCookie,
  readLegacySessionCookie,
  decodeLegacyToken,
} from "../legacyToken";
import { getLegacyCookieSession, revokeLegacySession } from "../legacySession";
import startSession from "../startSession";
import { checkCredentials, credentialsEnabled } from "./credentials";

// Keeps NextAuth's own routes answering for the tools that used them (health
// checks on /session, scripts that log in with /csrf + /callback/credentials),
// and carries sessions from before Better Auth over to it

export const NEXTAUTH_CREDENTIALS_PATH = "/sign-in/nextauth-credentials";
export const NEXTAUTH_SIGNOUT_PATH = "/signout";

// Relative paths and links back to this instance are allowed, like NextAuth's redirect callback
export function safeCallbackUrl(url: unknown, allowedOrigin?: string) {
  if (typeof url !== "string" || !url) return undefined;

  if (url.startsWith("/") && !url.startsWith("//") && !url.startsWith("/\\"))
    return url;

  try {
    const parsed = new URL(url);

    if (allowedOrigin && parsed.origin === allowedOrigin)
      return parsed.pathname + parsed.search + parsed.hash;
  } catch {}

  return undefined;
}

function getRequestCookies(ctx: GenericEndpointContext) {
  const header =
    ctx.headers?.get("cookie") ?? ctx.request?.headers.get("cookie") ?? "";

  return Object.fromEntries(parseCookies(header)) as Record<string, string>;
}

function getRequestOrigin(ctx: GenericEndpointContext) {
  try {
    return new URL(ctx.context.baseURL).origin;
  } catch {
    return undefined;
  }
}

const csrfCookieName = () =>
  `${shouldUseSecureCookies() ? "__Host-" : ""}next-auth.csrf-token`;

const hashCsrfToken = (token: string) =>
  createHash("sha256").update(`${token}${getAuthSecret()}`).digest("hex");

function readCsrfCookie(cookies: Record<string, string>) {
  const [token, hash] = (cookies[csrfCookieName()] ?? "").split("|");

  if (!token || !hash) return undefined;

  const expected = new TextEncoder().encode(hashCsrfToken(token));
  const actual = new TextEncoder().encode(hash);

  return expected.length === actual.length && timingSafeEqual(expected, actual)
    ? token
    : undefined;
}

// NextAuth's double submit check: the token in the body has to match the cookie set by /csrf
function isValidCsrf(ctx: GenericEndpointContext, bodyToken: unknown) {
  const token = readCsrfCookie(getRequestCookies(ctx));

  return !!token && typeof bodyToken === "string" && bodyToken === token;
}

function expireLegacyCookies(
  ctx: GenericEndpointContext,
  cookies: Record<string, string>
) {
  for (const cookie of expireLegacySessionCookies(cookies))
    ctx.responseHeaders?.append("set-cookie", cookie);
}

// The current session, from a Better Auth cookie or a NextAuth one. A web
// session from before Better Auth is swapped for a Better Auth session and
// revoked, so a copy of its cookie stops working. An app session or API key
// (the mobile app puts its session in its web views' cookies) is checked on
// every request instead, like NextAuth did, so revoking it ends the web view's
// access too and nothing is stored for it.
export async function getOrUpgradeSession(ctx: GenericEndpointContext) {
  const session = await getSessionFromCtx(ctx);

  if (session) return session;

  const cookies = getRequestCookies(ctx);

  if (!hasLegacySessionCookie(cookies)) return null;

  const legacySession = await getLegacyCookieSession(cookies);
  const user = legacySession
    ? await ctx.context.internalAdapter.findUserById(String(legacySession.id))
    : null;

  if (!legacySession || !user) {
    expireLegacyCookies(ctx, cookies);
    return null;
  }

  if (!legacySession.sessionId)
    return {
      session: {
        id: legacySession.jti,
        userId: user.id,
        expiresAt: new Date(legacySession.exp * 1000),
        createdAt: new Date(legacySession.iat * 1000),
        updatedAt: new Date(legacySession.iat * 1000),
      },
      user,
    };

  expireLegacyCookies(ctx, cookies);

  const upgraded = await startSession(ctx, legacySession.id);

  await revokeLegacySession(legacySession).catch((error) =>
    console.error("Could not revoke the carried over session:", error)
  );

  return upgraded;
}

const formBodyMetadata = {
  allowedMediaTypes: ["application/x-www-form-urlencoded", "application/json"],
};

const isJson = (value: unknown) => value === true || value === "true";

export const nextAuthCompat = () =>
  ({
    id: "nextauth-compat",
    // These check NextAuth's CSRF token instead of the Origin header, which
    // scripts logging in with curl and the like don't send
    init: (ctx) => ({
      context: {
        skipOriginCheck: ctx.skipOriginCheck === true || [
          ...(Array.isArray(ctx.skipOriginCheck) ? ctx.skipOriginCheck : []),
          NEXTAUTH_CREDENTIALS_PATH,
          NEXTAUTH_SIGNOUT_PATH,
        ],
      },
    }),
    endpoints: {
      nextAuthCsrf: createAuthEndpoint(
        "/csrf",
        { method: "GET" },
        async (ctx) => {
          ctx.setHeader("cache-control", "no-store");

          let csrfToken = readCsrfCookie(getRequestCookies(ctx));

          if (!csrfToken) {
            csrfToken = randomBytes(32).toString("hex");

            ctx.setCookie(
              csrfCookieName(),
              `${csrfToken}|${hashCsrfToken(csrfToken)}`,
              {
                httpOnly: true,
                sameSite: "lax",
                path: "/",
                secure: shouldUseSecureCookies(),
              }
            );
          }

          return ctx.json({ csrfToken });
        }
      ),
      nextAuthSession: createAuthEndpoint(
        "/session",
        { method: "GET" },
        async (ctx) => {
          ctx.setHeader("cache-control", "no-store");

          const session = await getOrUpgradeSession(ctx);

          if (!session) return ctx.json({});

          const user = await prisma.user.findUnique({
            where: {
              id: Number(session.user.id),
            },
          });

          if (!user) return ctx.json({});

          return ctx.json({
            user: {
              name: user.name,
              email: user.email,
              image: user.image,
              id: user.id,
            },
            expires: new Date(session.session.expiresAt).toISOString(),
          });
        }
      ),
      nextAuthCredentials: createAuthEndpoint(
        NEXTAUTH_CREDENTIALS_PATH,
        {
          method: "POST",
          body: z.record(z.string(), z.any()).optional(),
          metadata: formBodyMetadata,
        },
        async (ctx) => {
          const body = ctx.body ?? {};
          const origin = getRequestOrigin(ctx);
          const respond = (url: string, status: 200 | 401) => {
            if (isJson(body.json)) {
              ctx.setStatus(status);
              return ctx.json({ url });
            }

            throw ctx.redirect(url);
          };

          if (!credentialsEnabled() || !isValidCsrf(ctx, body.csrfToken))
            return respond(`${origin ?? ""}/login?csrf=true`, 200);

          const result = await checkCredentials(body);

          if (!result.ok)
            return respond(
              `${ctx.context.baseURL}/error?error=${encodeURIComponent(
                result.message
              )}`,
              401
            );

          await startSession(ctx, result.userId);

          return respond(
            `${origin ?? ""}${
              safeCallbackUrl(body.callbackUrl, origin) ?? "/"
            }`,
            200
          );
        }
      ),
      nextAuthSignOut: createAuthEndpoint(
        NEXTAUTH_SIGNOUT_PATH,
        {
          method: "POST",
          body: z.record(z.string(), z.any()).optional(),
          metadata: formBodyMetadata,
        },
        async (ctx) => {
          const body = ctx.body ?? {};
          const origin = getRequestOrigin(ctx);

          if (!isValidCsrf(ctx, body.csrfToken)) {
            if (isJson(body.json)) {
              ctx.setStatus(403);
              return ctx.json({ url: `${origin ?? ""}/login` });
            }

            throw ctx.redirect("/login");
          }

          const session = await getSessionFromCtx(ctx);

          if (session)
            await ctx.context.internalAdapter.deleteSession(
              session.session.token
            );

          deleteSessionCookie(ctx);
          await signOutLegacySession(ctx);

          const url = `${origin ?? ""}${
            safeCallbackUrl(body.callbackUrl, origin) ?? "/"
          }`;

          if (isJson(body.json)) return ctx.json({ url });

          throw ctx.redirect(url);
        }
      ),
    },
    hooks: {
      after: [
        {
          // Only requests from a browser, the API routes' own session checks must not start sessions
          matcher: (ctx) => ctx.path === "/get-session" && !!ctx.request,
          handler: createAuthMiddleware(async (ctx) => {
            const returned = ctx.context.returned as
              | { user?: { id: string } }
              | null
              | undefined;

            if (!returned || returned instanceof Error) {
              const session = await getOrUpgradeSession(ctx).catch((error) => {
                console.error("Could not carry the old session over:", error);
                return null;
              });

              if (session) return ctx.json(session);

              return;
            }

            // NextAuth's session callback kept subscriptions in sync on every session check
            if (process.env.STRIPE_SECRET_KEY && returned.user?.id) {
              const user = await prisma.user.findUnique({
                where: {
                  id: Number(returned.user.id),
                },
                include: {
                  subscriptions: true,
                  parentSubscription: true,
                },
              });

              await verifySubscription(user).catch((error) =>
                console.error("Could not verify the subscription:", error)
              );
            }
          }),
        },
        {
          matcher: (ctx) => ctx.path === "/sign-out",
          handler: createAuthMiddleware(async (ctx) => {
            await signOutLegacySession(ctx);
          }),
        },
        {
          // Apple only sends the name the first time someone signs in, as a form field
          // next to the code. A new user gets it from Better Auth, an existing one here
          matcher: (ctx) =>
            ctx.path === "/callback/:id" && ctx.params?.id === "apple",
          handler: createAuthMiddleware(async (ctx) => {
            const user = ctx.context.newSession?.user;
            const name = parseAppleSignupName(ctx.query);

            if (!user || user.name || !name) return;

            await prisma.user.update({
              where: {
                id: Number(user.id),
              },
              data: {
                name,
              },
            });
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;

async function signOutLegacySession(ctx: GenericEndpointContext) {
  const cookies = getRequestCookies(ctx);

  if (!hasLegacySessionCookie(cookies)) return;

  const token = await decodeLegacyToken(readLegacySessionCookie(cookies));

  if (token) await revokeLegacySession(token);

  expireLegacyCookies(ctx, cookies);
}
