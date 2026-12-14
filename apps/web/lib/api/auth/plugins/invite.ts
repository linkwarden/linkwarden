import { createHash, randomBytes } from "crypto";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import * as z from "zod";
import { prisma } from "@linkwarden/prisma";
import updateSeats from "@/lib/api/billing/updateSeats";
import sendInvitationRequest from "@/lib/api/sendInvitationRequest";
import { getAuthSecret, getLegacyAuthSecrets } from "../config";
import startSession from "../startSession";
import { safeCallbackUrl } from "./nextAuthCompat";

// Invitations work the way NextAuth's "invite" email provider did: the token
// is stored hashed in VerificationToken for 20 minutes and the link goes to
// /api/v1/auth/callback/invite, so links sent before the switch still work

const INVITE_MAX_AGE = 20 * 60;

const emailEnabled = () =>
  !!(process.env.EMAIL_FROM && process.env.EMAIL_SERVER);

const hashToken = (token: string, secret: string) =>
  createHash("sha256").update(`${token}${secret}`).digest("hex");

// Same normalization NextAuth applied to the address
function normalizeEmail(email: string) {
  const [local, domain = ""] = email.toLowerCase().trim().split("@");

  return `${local}@${domain.split(",")[0]}`;
}

async function addSeatForMember(user: {
  id: number;
  parentSubscriptionId: number | null;
}) {
  const { parentSubscriptionId } = user;

  if (!parentSubscriptionId) return;

  const parentSubscription = await prisma.subscription.findFirst({
    where: {
      id: parentSubscriptionId,
    },
  });

  // Count child users with verified email under a specific subscription, excluding the current user
  const verifiedChildUsersCount = await prisma.user.count({
    where: {
      parentSubscriptionId,
      id: {
        not: user.id,
      },
      emailVerified: {
        not: null,
      },
    },
  });

  if (
    process.env.STRIPE_SECRET_KEY &&
    parentSubscription?.quantity &&
    parentSubscription.provider === "STRIPE" &&
    parentSubscription.stripeSubscriptionId &&
    verifiedChildUsersCount + 2 > // add current user and the admin
      parentSubscription.quantity
  ) {
    // Add seat if the user count exceeds the subscription limit
    await updateSeats(
      parentSubscription.stripeSubscriptionId,
      verifiedChildUsersCount + 2
    );
  }
}

export const invite = () =>
  ({
    id: "linkwarden-invite",
    endpoints: {
      sendInvite: createAuthEndpoint(
        "/invite/send",
        {
          method: "POST",
          body: z.object({
            email: z.string(),
            callbackURL: z.string().optional(),
          }),
        },
        async (ctx) => {
          if (!emailEnabled())
            throw new APIError("NOT_FOUND", {
              message: "Email isn't set up on this instance.",
            });

          const identifier = normalizeEmail(ctx.body.email);

          const user = await prisma.user.findFirst({
            where: {
              email: identifier,
              emailVerified: null,
            },
            include: {
              accounts: true,
              parentSubscription: {
                include: {
                  user: {
                    select: {
                      email: true,
                    },
                  },
                },
              },
            },
          });

          const parentSubscriptionEmail = user?.parentSubscription?.user.email;

          if (!user || !parentSubscriptionEmail)
            throw new APIError("BAD_REQUEST", { message: "Invalid email." });

          const recentVerificationRequestsCount =
            await prisma.verificationToken.count({
              where: {
                identifier,
                createdAt: {
                  gt: new Date(new Date().getTime() - 1000 * 60 * 5), // 5 minutes
                },
              },
            });

          if (recentVerificationRequestsCount >= 4)
            throw new APIError("TOO_MANY_REQUESTS", {
              message: "Too many requests. Please try again later.",
            });

          // NextAuth linked an "invite" account to members who had none, which
          // keeps a later SSO login from being linked to them automatically
          if (user.accounts.length === 0)
            await prisma.account.create({
              data: {
                userId: user.id,
                type: "email",
                provider: "invite",
                providerAccountId: identifier,
              },
            });

          const token = randomBytes(32).toString("hex");

          await prisma.verificationToken.create({
            data: {
              identifier,
              token: hashToken(token, getAuthSecret() as string),
              expires: new Date(Date.now() + INVITE_MAX_AGE * 1000),
            },
          });

          const url = `${
            ctx.context.baseURL
          }/callback/invite?${new URLSearchParams({
            callbackUrl: safeCallbackUrl(ctx.body.callbackURL) ?? "/",
            token,
            email: identifier,
          })}`;

          await sendInvitationRequest({
            parentSubscriptionEmail,
            identifier,
            url,
            from: process.env.EMAIL_FROM as string,
            token,
          });

          return ctx.json({ ok: true });
        }
      ),
      acceptInvite: createAuthEndpoint(
        "/invite/accept",
        {
          method: "GET",
          query: z.object({
            token: z.string().optional(),
            email: z.string().optional(),
            callbackUrl: z.string().optional(),
          }),
        },
        async (ctx) => {
          const fail = (error: string) =>
            ctx.redirect(`/login?error=${encodeURIComponent(error)}`);

          const { token, email, callbackUrl } = ctx.query;

          if (!token || !email) throw fail("Verification");

          const identifier = normalizeEmail(email);

          let verificationToken = null;

          // Links sent before BETTER_AUTH_SECRET replaced NEXTAUTH_SECRET were hashed with the old one
          for (const secret of getLegacyAuthSecrets()) {
            verificationToken = await prisma.verificationToken
              .delete({
                where: {
                  identifier_token: {
                    identifier,
                    token: hashToken(token, secret),
                  },
                },
              })
              .catch(() => null);

            if (verificationToken) break;
          }

          if (!verificationToken || verificationToken.expires < new Date())
            throw fail("Verification");

          const user = await prisma.user.findUnique({
            where: {
              email: identifier,
            },
          });

          if (!user) throw fail("Verification");

          // An email link verifies the address and logs in, so it must never work for
          // an unverified account with a password: whoever set it may not own the inbox
          if (user.password && !user.emailVerified) throw fail("AccessDenied");

          if (!user.emailVerified) await addSeatForMember(user);

          await prisma.user.update({
            where: {
              id: user.id,
            },
            data: {
              emailVerified: new Date(),
            },
          });

          await startSession(ctx, user.id);

          throw ctx.redirect(safeCallbackUrl(callbackUrl) ?? "/");
        }
      ),
    },
  }) satisfies BetterAuthPlugin;
