import type { GenericEndpointContext } from "better-auth";
import { setSessionCookie } from "better-auth/cookies";

// Signs a user in from one of Linkwarden's own endpoints (credentials, invite
// links, the NextAuth-compatible routes) with a regular Better Auth session
export default async function startSession(
  ctx: GenericEndpointContext,
  userId: number
) {
  const session = await ctx.context.internalAdapter.createSession(
    String(userId)
  );
  const user = await ctx.context.internalAdapter.findUserById(String(userId));

  if (!session || !user) throw new Error("Could not create the session.");

  await setSessionCookie(ctx, { session, user });

  return { session, user };
}
