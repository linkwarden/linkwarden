import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import * as z from "zod";
import verifyByCredentials from "@/lib/api/verifyByCredentials";
import startSession from "../startSession";

export const credentialsEnabled = () =>
  // undefined is for backwards compatibility
  process.env.NEXT_PUBLIC_CREDENTIALS_ENABLED !== "false";

export type CredentialsResult =
  | { ok: true; userId: number }
  | { ok: false; message: string; code: string };

// The messages are the ones the NextAuth credentials provider gave, which the
// login page and older clients look for
export async function checkCredentials(input: {
  username?: unknown;
  password?: unknown;
  code?: unknown;
}): Promise<CredentialsResult> {
  console.log("User log in attempt...");

  const result = await verifyByCredentials({
    username: typeof input.username === "string" ? input.username : "",
    password: typeof input.password === "string" ? input.password : "",
    // A code of another type is turned down as a wrong code
    code: input.code as string | undefined,
  });

  if (result.status === "success") return { ok: true, userId: result.user.id };

  if (result.status === "email_not_verified")
    return {
      ok: false,
      message: "Email not verified.",
      code: "EMAIL_NOT_VERIFIED",
    };

  if (result.status === "invalid_code")
    return {
      ok: false,
      message: result.response,
      code: "INVALID_VERIFICATION_CODE",
    };

  return {
    ok: false,
    message: "Invalid credentials.",
    code: "INVALID_CREDENTIALS",
  };
}

export const credentials = () =>
  ({
    id: "linkwarden-credentials",
    endpoints: {
      signInCredentials: createAuthEndpoint(
        "/sign-in/credentials",
        {
          method: "POST",
          // Missing fields are a wrong password, like NextAuth's credentials provider took them
          body: z.object({
            username: z.string().optional(),
            password: z.string().optional(),
            code: z.unknown().optional(),
          }),
        },
        async (ctx) => {
          if (!credentialsEnabled())
            throw new APIError("BAD_REQUEST", {
              message: "Login with credentials is disabled.",
            });

          const result = await checkCredentials(ctx.body);

          if (!result.ok)
            throw new APIError("UNAUTHORIZED", {
              message: result.message,
              code: result.code,
            });

          const { user } = await startSession(ctx, result.userId);

          return ctx.json({ user: { id: Number(user.id) } });
        }
      ),
    },
  }) satisfies BetterAuthPlugin;
