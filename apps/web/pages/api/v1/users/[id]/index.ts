import type { NextApiRequest, NextApiResponse } from "next";
import { fromNodeHeaders } from "better-auth/node";
import getUserById from "@/lib/api/controllers/users/userId/getUserById";
import updateUserById from "@/lib/api/controllers/users/userId/updateUserById";
import deleteUserById from "@/lib/api/controllers/users/userId/deleteUserById";
import { prisma } from "@linkwarden/prisma";
import verifySubscription from "@/lib/api/billing/verifySubscription";
import { isStoreBillingConfigured } from "@/lib/api/billing/syncStoreSubscription";
import verifyToken from "@/lib/api/verifyToken";
import { auth } from "@/lib/api/auth";
import { limitPasswordAttempts } from "@/lib/api/auth/passwordAttemptLimit";

const BILLING_ENABLED =
  Boolean(process.env.STRIPE_SECRET_KEY) || isStoreBillingConfigured();

const hasPassword = (value: unknown) => typeof value === "string" && !!value;

// The password prompts in the settings (changing the email or password,
// deleting the account) get the same limit as signing in
function tooManyPasswordAttempts(req: NextApiRequest, res: NextApiResponse) {
  const limit = limitPasswordAttempts(req.headers, "account-password");

  if (limit.allowed) return false;

  res.setHeader("Retry-After", String(limit.retryAfter));
  res.status(429).json({ response: limit.message });
  return true;
}

// Moves the browser that changed the password to a new session, so a copy of
// its old cookie stops working like every other session did
async function renewWebSession(
  req: NextApiRequest,
  res: NextApiResponse,
  sessionRowId?: string
) {
  try {
    const { headers } = await auth.api.rotateSession({
      headers: fromNodeHeaders(req.headers),
      returnHeaders: true,
    });

    res.setHeader("Set-Cookie", headers.getSetCookie());
  } catch (error) {
    console.log("Couldn't renew the session after a password change:", error);

    // Signed out rather than left on a session someone may have copied
    if (sessionRowId)
      await prisma.session.deleteMany({ where: { id: sessionRowId } });
  }
}

export default async function users(req: NextApiRequest, res: NextApiResponse) {
  const token = await verifyToken({ req });

  const queryId = Number(req.query.id);

  if (!queryId) {
    return res.status(400).json({ response: "Invalid request." });
  }

  if (typeof token === "string") {
    res.status(401).json({ response: token });
    return null;
  }

  const user = await prisma.user.findUnique({
    where: {
      id: token?.id,
    },
  });

  const isServerAdmin = user?.id === Number(process.env.NEXT_PUBLIC_ADMIN || 1);

  const userId = token.id;

  // Only DELETE lets the server admin act on another user. Reading and
  // changing an account is for its owner.
  if (req.method === "GET") {
    if (userId !== queryId)
      return res.status(401).json({ response: "Permission denied." });

    const users = await getUserById(userId);
    return res.status(users.status).json({ response: users.response });
  }

  // Non-subscribers (when billing is enabled) are normally blocked below, but they are still allowed to delete their own account. The password check is only bypassed for accounts that don't have a password (e.g. SSO users).
  let bypassPasswordForDeletion = false;

  if (BILLING_ENABLED) {
    const user = await prisma.user.findUnique({
      where: {
        id: token.id,
      },
      include: {
        subscriptions: true,
        parentSubscription: true,
      },
    });

    if (user) {
      const subscribedUser = await verifySubscription(user);
      if (!subscribedUser) {
        const isSelfDeletion = req.method === "DELETE" && userId === queryId;

        if (!isSelfDeletion) {
          return res.status(401).json({
            response:
              "You are not a subscriber, feel free to reach out to us at support@linkwarden.app if you think this is an issue.",
          });
        }

        bypassPasswordForDeletion = !user.password;
      }
    } else {
      return res.status(404).json({ response: "User not found." });
    }
  }

  if (req.method === "PUT") {
    if (userId !== queryId)
      return res.status(401).json({ response: "Permission denied." });

    if (process.env.NEXT_PUBLIC_DEMO === "true")
      return res.status(400).json({
        response:
          "This action is disabled because this is a read-only demo of Linkwarden.",
      });

    if (
      (hasPassword(req.body?.password) || hasPassword(req.body?.oldPassword)) &&
      tooManyPasswordAttempts(req, res)
    )
      return;

    // A changed password signs out every other session, and the browser that
    // changed it carries on with a new one
    const updated = await updateUserById(
      userId,
      req.body,
      token.source === "session" ? token.sessionRowId : undefined
    );

    if (
      updated.status === 200 &&
      hasPassword(req.body?.newPassword) &&
      token.source === "session"
    )
      await renewWebSession(req, res, token.sessionRowId);

    return res.status(updated.status).json({ response: updated.response });
  } else if (req.method === "DELETE") {
    if (process.env.NEXT_PUBLIC_DEMO === "true")
      return res.status(400).json({
        response:
          "This action is disabled because this is a read-only demo of Linkwarden.",
      });

    if (hasPassword(req.body?.password) && tooManyPasswordAttempts(req, res))
      return;

    const updated = await deleteUserById(
      userId,
      req.body,
      isServerAdmin,
      queryId,
      bypassPasswordForDeletion
    );
    return res.status(updated.status).json({ response: updated.response });
  }
}
