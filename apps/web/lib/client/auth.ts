import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({
  basePath: "/api/v1/auth",
  // NextAuth's session provider was set up not to refetch on focus either
  sessionOptions: {
    refetchOnWindowFocus: false,
  },
});

type Credentials = {
  username: string;
  password: string;
  code?: string;
};

// Answers like NextAuth's signIn("credentials", { redirect: false }) did, so
// error is the message to show (e.g. "Email not verified.")
export async function signInWithCredentials(credentials: Credentials) {
  const { error } = await authClient.$fetch("/sign-in/credentials", {
    method: "POST",
    body: credentials,
  });

  if (error) return { ok: false, error: error.message as string | undefined };

  // Loads the new session, which sends the user on (see AuthRedirect)
  authClient.$store.notify("$sessionSignal");

  return { ok: true, error: undefined };
}

// Sends the browser on to the provider, or answers that it couldn't (e.g. for
// a provider the server left out because of missing settings)
export async function signInWithProvider(provider: string) {
  const { error } = await authClient.signIn.social({
    provider,
    // Back to this page, like NextAuth, which then sends the user on
    callbackURL: window.location.pathname + window.location.search,
    errorCallbackURL: "/login",
  });

  return { ok: !error };
}

export async function sendInvite(
  email: string | null | undefined,
  callbackURL: string
) {
  return await authClient.$fetch("/invite/send", {
    method: "POST",
    body: { email: email ?? "", callbackURL },
  });
}

// Reloads the page once signed out, which NextAuth's signOut() did too
export async function signOut() {
  await authClient.signOut();

  const url = window.location.href;

  window.location.href = url;

  if (url.includes("#")) window.location.reload();
}
