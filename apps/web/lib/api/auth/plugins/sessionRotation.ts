import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  getSessionFromCtx,
} from "better-auth/api";
import startSession from "../startSession";

// Swaps the web session a request came with for a new one, so a copy of the
// old session cookie stops working. Only Linkwarden's own routes call it,
// through auth.api: it isn't served over HTTP.
export const sessionRotation = () =>
  ({
    id: "linkwarden-session-rotation",
    endpoints: {
      rotateSession: createAuthEndpoint(
        "/rotate-session",
        {
          method: "POST",
          metadata: {
            SERVER_ONLY: true,
          },
        },
        async (ctx) => {
          const current = await getSessionFromCtx(ctx);

          if (!current) throw new APIError("UNAUTHORIZED");

          await startSession(ctx, Number(current.user.id));
          await ctx.context.internalAdapter.deleteSession(
            current.session.token
          );

          return ctx.json({ success: true });
        }
      ),
    },
  }) satisfies BetterAuthPlugin;
