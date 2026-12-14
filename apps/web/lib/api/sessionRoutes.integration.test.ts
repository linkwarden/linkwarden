import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import crypto from "crypto";
import {
  Browser,
  SESSION_COOKIE,
  createBrowser,
  startAuthServer,
} from "./auth/authTestServer";

// Signing in and out, and changing the password, through the real API routes
// and Better Auth, against a real database (DATABASE_URL).

vi.mock("next-i18next.config", () => ({
  i18n: { locales: ["en"] },
}));

const SECRET = "session-routes-integration-secret";
const LEGACY_COOKIE = "next-auth.session-token";
const PASSWORD = "old-password-123";
const NEW_PASSWORD = "new-password-456";

let prisma: typeof import("@linkwarden/prisma").prisma;
let sessionRoute: typeof import("@/pages/api/v1/session").default;
let userRoute: typeof import("@/pages/api/v1/users/[id]").default;
let meRoute: typeof import("@/pages/api/v1/users/me").default;
let createSession: typeof import("./controllers/session/createSession").default;
let postToken: typeof import("./controllers/tokens/postToken").default;
let encodeLegacyToken: typeof import("./auth/legacyToken").encodeLegacyToken;
let server: Awaited<ReturnType<typeof startAuthServer>>;

const createdUserIds: number[] = [];

type Request = {
  method?: string;
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
  body?: unknown;
};

// Calls a route the way Next.js would and collects the response
const call = async (handler: any, request: Request = {}) => {
  const headers: Record<string, any> = {};
  const state = { status: 200, body: undefined as any };

  const res: any = {
    status(code: number) {
      state.status = code;
      return res;
    },
    getHeader: (name: string) => headers[name.toLowerCase()],
    setHeader(name: string, value: any) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    json(body: any) {
      state.body = body;
      return res;
    },
    send(body: any) {
      state.body = body;
      return res;
    },
    end: () => res,
  };

  await handler(
    {
      method: "GET",
      query: {},
      headers: {},
      cookies: {},
      ...request,
    },
    res
  );

  const setCookies: string[] = [].concat(headers["set-cookie"] ?? []);
  return { ...state, setCookies };
};

const bearer = (token: string): Request => ({
  headers: { authorization: `Bearer ${token}` },
});

const legacyCookie = (value: string): Request => ({
  headers: { cookie: `${LEGACY_COOKIE}=${value}` },
  cookies: { [LEGACY_COOKIE]: value },
});

const createUser = async ({ withPassword = true } = {}) => {
  const suffix = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const user = await prisma.user.create({
    data: {
      username: `session_routes_${suffix}`,
      email: `session_routes_${suffix}@example.com`,
      emailVerified: new Date(),
      password: withPassword ? bcrypt.hashSync(PASSWORD, 4) : undefined,
    },
  });

  createdUserIds.push(user.id);
  return user;
};

// A browser that signed in on the login page
const webSession = async (user: { username: string | null }) => {
  const browser = createBrowser(server.origin);
  const signedIn = await browser.request("/api/v1/auth/sign-in/credentials", {
    json: { username: user.username, password: PASSWORD },
  });

  expect(signedIn.status).toBe(200);
  expect(browser.jar.has(SESSION_COOKIE)).toBe(true);

  return browser;
};

// The cookie NextAuth gave a browser that signed in before Better Auth
const legacyWebSession = (userId: number, sessionVersion = 0) =>
  encodeLegacyToken({
    token: {
      id: userId,
      sub: userId,
      sessionId: crypto.randomUUID(),
      sessionVersion,
    },
  });

const appSession = async (userId: number, name = "Phone") =>
  ((await createSession(userId, name)).response as { token: string }).token;

const apiKey = async (userId: number) =>
  (
    (
      await postToken(
        { name: `key_${Math.random().toString(16).slice(2)}`, expires: 4 },
        userId
      )
    ).response as { secretKey: string }
  ).secretKey;

const isSignedIn = async (request: Request) =>
  (await call(meRoute, request)).status === 200;

const browserIsSignedIn = (browser: Browser) =>
  isSignedIn(browser.asNextRequest());

const changePassword = (
  user: { id: number; username: string | null; email: string | null },
  request: Request,
  oldPassword = PASSWORD
) =>
  call(userRoute, {
    ...request,
    method: "PUT",
    query: { id: String(user.id) },
    body: {
      username: user.username,
      email: user.email,
      oldPassword,
      newPassword: NEW_PASSWORD,
    },
  });

// What a page load asks for
const getSession = (browser: Browser) =>
  browser.request("/api/v1/auth/get-session");

describe.skipIf(!process.env.DATABASE_URL)(
  "session routes with a real database",
  () => {
    beforeAll(async () => {
      // Read when the routes load
      vi.stubEnv("NEXTAUTH_SECRET", SECRET);
      vi.stubEnv("BETTER_AUTH_SECRET", "");
      vi.stubEnv("BETTER_AUTH_URL", "");
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      vi.stubEnv("NEXT_PUBLIC_DEMO", "false");
      vi.stubEnv("EMAIL_FROM", "");
      vi.stubEnv("EMAIL_SERVER", "");

      server = await startAuthServer();

      prisma = (await import("@linkwarden/prisma")).prisma;
      sessionRoute = (await import("@/pages/api/v1/session")).default;
      userRoute = (await import("@/pages/api/v1/users/[id]")).default;
      meRoute = (await import("@/pages/api/v1/users/me")).default;
      createSession = (await import("./controllers/session/createSession"))
        .default;
      postToken = (await import("./controllers/tokens/postToken")).default;
      encodeLegacyToken = (await import("./auth/legacyToken"))
        .encodeLegacyToken;
    });

    afterAll(async () => {
      await server?.close();

      if (!prisma) return;

      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      await prisma.$disconnect();
      vi.unstubAllEnvs();
    });

    describe("DELETE /api/v1/session", () => {
      it("revokes the app session it's called with and nothing else", async () => {
        const user = await createUser();
        const otherUser = await createUser();
        const phone = await appSession(user.id, "Phone");
        const tablet = await appSession(user.id, "Tablet");
        const key = await apiKey(user.id);
        const browser = await webSession(user);
        const otherPhone = await appSession(otherUser.id);

        const signedOut = await call(sessionRoute, {
          ...bearer(phone),
          method: "DELETE",
        });
        expect(signedOut.status).toBe(200);

        expect(await isSignedIn(bearer(phone))).toBe(false);
        expect(await isSignedIn(bearer(tablet))).toBe(true);
        expect(await isSignedIn(bearer(key))).toBe(true);
        expect(await browserIsSignedIn(browser)).toBe(true);
        expect(await isSignedIn(bearer(otherPhone))).toBe(true);

        const again = await call(sessionRoute, {
          ...bearer(phone),
          method: "DELETE",
        });
        expect(again.status).toBe(401);
      });

      it("leaves an API key working when a client signs out with one", async () => {
        const user = await createUser();
        const key = await apiKey(user.id);

        const signedOut = await call(sessionRoute, {
          ...bearer(key),
          method: "DELETE",
        });

        expect(signedOut.status).toBe(404);
        expect(await isSignedIn(bearer(key))).toBe(true);
      });

      it("leaves a web session and the user's app sessions alone", async () => {
        const user = await createUser();
        const browser = await webSession(user);
        const phone = await appSession(user.id);

        const signedOut = await call(sessionRoute, {
          ...browser.asNextRequest(),
          method: "DELETE",
        });

        expect(signedOut.status).toBe(404);
        expect(await browserIsSignedIn(browser)).toBe(true);
        expect(await isSignedIn(bearer(phone))).toBe(true);
      });

      it("leaves a NextAuth web session alone too", async () => {
        const user = await createUser();
        const browser = await legacyWebSession(user.id);
        const phone = await appSession(user.id);

        const signedOut = await call(sessionRoute, {
          ...legacyCookie(browser),
          method: "DELETE",
        });

        expect(signedOut.status).toBe(404);
        expect(await isSignedIn(legacyCookie(browser))).toBe(true);
        expect(await isSignedIn(bearer(phone))).toBe(true);
      });

      it("needs a session", async () => {
        const signedOut = await call(sessionRoute, { method: "DELETE" });

        expect(signedOut.status).toBe(401);
      });

      it("works when logging in with credentials is disabled", async () => {
        const user = await createUser();
        const phone = await appSession(user.id);

        vi.stubEnv("NEXT_PUBLIC_CREDENTIALS_ENABLED", "false");
        try {
          const signedOut = await call(sessionRoute, {
            ...bearer(phone),
            method: "DELETE",
          });
          expect(signedOut.status).toBe(200);

          const login = await call(sessionRoute, {
            method: "POST",
            body: { username: user.username, password: PASSWORD },
          });
          expect(login.status).toBe(400);
        } finally {
          vi.stubEnv("NEXT_PUBLIC_CREDENTIALS_ENABLED", "true");
        }

        expect(await isSignedIn(bearer(phone))).toBe(false);
      });
    });

    describe("PUT /api/v1/users/:id with a new password", () => {
      it("keeps the browser that changed it signed in on a new session and signs out everything else", async () => {
        const user = await createUser();
        const browser = await webSession(user);
        const otherBrowser = await webSession(user);
        const nextAuthBrowser = await legacyWebSession(user.id);
        const phone = await appSession(user.id);
        const key = await apiKey(user.id);
        // As someone who copied the browser's cookie would send it
        const copied = browser.asNextRequest();

        const changed = await changePassword(user, browser.asNextRequest());
        expect(changed.status).toBe(200);

        const renewed = changed.setCookies.find((header) =>
          header.startsWith(`${SESSION_COOKIE}=`)
        );
        expect(renewed).toBeDefined();
        expect(renewed).not.toMatch(/max-age=0/i);
        const value = renewed!.slice(
          SESSION_COOKIE.length + 1,
          renewed!.indexOf(";")
        );
        expect(value).not.toBe(browser.jar.get(SESSION_COOKIE));
        browser.jar.set(SESSION_COOKIE, value);

        expect(await browserIsSignedIn(browser)).toBe(true);
        expect((await getSession(browser)).body?.user?.id).toBe(
          String(user.id)
        );
        expect(await isSignedIn(copied)).toBe(false);
        expect(await prisma.session.count({ where: { userId: user.id } })).toBe(
          1
        );

        expect(await browserIsSignedIn(otherBrowser)).toBe(false);
        expect((await getSession(otherBrowser)).body).toBeNull();
        expect(await isSignedIn(legacyCookie(nextAuthBrowser))).toBe(false);
        expect(await isSignedIn(bearer(phone))).toBe(false);
        expect(await isSignedIn(bearer(key))).toBe(false);
      });

      it("signs the browser out when it can't move it to a new session", async () => {
        const user = await createUser();
        const browser = await webSession(user);
        const { auth } = await import("@/lib/api/auth");
        const rotate = vi
          .spyOn(auth.api, "rotateSession")
          .mockRejectedValueOnce(new Error("The database went away"));

        try {
          const changed = await changePassword(user, browser.asNextRequest());
          expect(changed.status).toBe(200);
          expect(changed.setCookies).toEqual([]);
        } finally {
          rotate.mockRestore();
        }

        expect(await browserIsSignedIn(browser)).toBe(false);
        expect(await prisma.session.count({ where: { userId: user.id } })).toBe(
          0
        );
      });

      it("signs every web session out when it's changed from the app", async () => {
        const user = await createUser();
        const browser = await webSession(user);
        const phone = await appSession(user.id);

        const changed = await changePassword(user, bearer(phone));
        expect(changed.status).toBe(200);

        expect(await browserIsSignedIn(browser)).toBe(false);
        expect(await isSignedIn(bearer(phone))).toBe(false);
        expect(await prisma.session.count({ where: { userId: user.id } })).toBe(
          0
        );
      });

      it("signs no one out when the old password is wrong", async () => {
        const user = await createUser();
        const browser = await webSession(user);
        const nextAuthBrowser = await legacyWebSession(user.id);
        const phone = await appSession(user.id);
        const key = await apiKey(user.id);

        const changed = await changePassword(
          user,
          browser.asNextRequest(),
          "wrong-password-789"
        );
        expect(changed.status).toBe(400);
        expect(changed.setCookies).toEqual([]);

        expect(await browserIsSignedIn(browser)).toBe(true);
        expect(await isSignedIn(legacyCookie(nextAuthBrowser))).toBe(true);
        expect(await isSignedIn(bearer(phone))).toBe(true);
        expect(await isSignedIn(bearer(key))).toBe(true);
      });

      it("leaves the sessions alone on a profile update", async () => {
        const user = await createUser();
        const browser = await webSession(user);
        const otherBrowser = await webSession(user);

        const updated = await call(userRoute, {
          ...browser.asNextRequest(),
          method: "PUT",
          query: { id: String(user.id) },
          body: { username: user.username, email: user.email, name: "New" },
        });

        expect(updated.status).toBe(200);
        expect(updated.setCookies).toEqual([]);
        expect(await browserIsSignedIn(browser)).toBe(true);
        expect(await browserIsSignedIn(otherBrowser)).toBe(true);
      });

      it("keeps an SSO user's sessions when they create their first password", async () => {
        const user = await createUser({ withPassword: false });
        await prisma.account.create({
          data: {
            userId: user.id,
            type: "oidc",
            provider: "oidc",
            providerAccountId: `session_routes_${user.id}`,
          },
        });
        const nextAuthBrowser = await legacyWebSession(user.id);
        const phone = await appSession(user.id);

        const created = await call(userRoute, {
          ...legacyCookie(nextAuthBrowser),
          method: "PUT",
          query: { id: String(user.id) },
          body: {
            username: user.username,
            email: user.email,
            newPassword: NEW_PASSWORD,
          },
        });
        expect(created.status).toBe(200);

        expect(await isSignedIn(legacyCookie(nextAuthBrowser))).toBe(true);
        expect(await isSignedIn(bearer(phone))).toBe(true);
      });
    });

    describe("web sessions", () => {
      it("signs a browser out on its next page load once the password changed on another device", async () => {
        const user = await createUser();
        const browser = await webSession(user);
        const phone = await appSession(user.id);

        expect((await getSession(browser)).body?.user?.id).toBe(
          String(user.id)
        );

        const changed = await changePassword(user, bearer(phone));
        expect(changed.status).toBe(200);

        const afterwards = await getSession(browser);
        expect(afterwards.body).toBeNull();
        expect(await browserIsSignedIn(browser)).toBe(false);
      });

      it("signing out ends the session, so copies of its cookie stop working", async () => {
        const user = await createUser();
        const browser = await webSession(user);
        const otherBrowser = await webSession(user);
        const phone = await appSession(user.id);
        const copy = browser.asNextRequest();

        const signedOut = await browser.request("/api/v1/auth/sign-out", {
          json: {},
        });
        expect(signedOut.status).toBe(200);
        expect(browser.jar.has(SESSION_COOKIE)).toBe(false);

        expect(await isSignedIn(copy)).toBe(false);
        expect(await browserIsSignedIn(otherBrowser)).toBe(true);
        expect(await isSignedIn(bearer(phone))).toBe(true);

        // Web sessions aren't listed with the user's access tokens
        const tokens = await prisma.accessToken.findMany({
          where: { userId: user.id, revoked: false },
        });
        expect(tokens.map((token) => token.name)).toEqual(["Phone"]);
      });

      it("still clears the cookie when the account is gone", async () => {
        const user = await createUser();
        const browser = await webSession(user);
        await prisma.user.delete({ where: { id: user.id } });

        const signedOut = await browser.request("/api/v1/auth/sign-out", {
          json: {},
        });

        expect(signedOut.status).toBe(200);
        expect(browser.jar.has(SESSION_COOKIE)).toBe(false);
      });

      it("won't sign out from another site", async () => {
        const user = await createUser();
        const browser = await webSession(user);

        const signedOut = await browser.request("/api/v1/auth/sign-out", {
          json: {},
          headers: { origin: "https://evil.example" },
        });

        expect(signedOut.status).toBe(403);
        expect(await browserIsSignedIn(browser)).toBe(true);
      });
    });

    describe("sessions from before Better Auth", () => {
      it("swaps a NextAuth cookie for a Better Auth session on the next page load", async () => {
        const user = await createUser();
        const browser = createBrowser(server.origin);
        const nextAuthCookie = await legacyWebSession(user.id);
        browser.jar.set(LEGACY_COOKIE, nextAuthCookie);

        expect(await browserIsSignedIn(browser)).toBe(true);

        const pageLoad = await getSession(browser);
        expect(pageLoad.body?.user?.id).toBe(String(user.id));
        expect(browser.jar.has(LEGACY_COOKIE)).toBe(false);
        expect(browser.jar.has(SESSION_COOKIE)).toBe(true);

        expect(await browserIsSignedIn(browser)).toBe(true);
        expect((await getSession(browser)).body?.user?.id).toBe(
          String(user.id)
        );
      });

      it("swaps one split into chunks", async () => {
        const user = await createUser();
        const browser = createBrowser(server.origin);
        const nextAuthCookie = await encodeLegacyToken({
          token: {
            id: user.id,
            picture: `data:image/jpeg;base64, ${"A".repeat(3000)}`,
            sessionId: crypto.randomUUID(),
            sessionVersion: 0,
          },
        });
        (nextAuthCookie.match(/.{1,3933}/g) as string[]).forEach((chunk, i) =>
          browser.jar.set(`${LEGACY_COOKIE}.${i}`, chunk)
        );
        expect(browser.jar.size).toBe(2);

        expect((await getSession(browser)).body?.user?.id).toBe(
          String(user.id)
        );
        expect(Array.from(browser.jar.keys())).toEqual([SESSION_COOKIE]);
      });

      it("doesn't carry over one the password change revoked", async () => {
        const user = await createUser();
        const browser = createBrowser(server.origin);
        browser.jar.set(LEGACY_COOKIE, await legacyWebSession(user.id));

        await prisma.user.update({
          where: { id: user.id },
          data: { sessionVersion: { increment: 1 } },
        });

        expect((await getSession(browser)).body).toBeNull();
        // NextAuth cleared a session cookie it couldn't use too
        expect(browser.jar.size).toBe(0);
      });

      it("doesn't carry over one encrypted with another secret, or a garbled one", async () => {
        const user = await createUser();

        for (const value of [
          await encodeLegacyToken({
            token: { id: user.id, sessionId: crypto.randomUUID() },
            secret: "some-other-secret",
          }),
          "not-a-token",
        ]) {
          const browser = createBrowser(server.origin);
          browser.jar.set(LEGACY_COOKIE, value);

          expect((await getSession(browser)).body).toBeNull();
          expect(browser.jar.size).toBe(0);
        }
      });

      it("signing out with one revokes it, so copies stop working", async () => {
        const user = await createUser();
        const nextAuthCookie = await legacyWebSession(user.id);
        const browser = createBrowser(server.origin);
        browser.jar.set(LEGACY_COOKIE, nextAuthCookie);

        const signedOut = await browser.request("/api/v1/auth/sign-out", {
          json: {},
        });

        expect(signedOut.status).toBe(200);
        expect(browser.jar.size).toBe(0);
        expect(await isSignedIn(legacyCookie(nextAuthCookie))).toBe(false);
      });

      it("signs the mobile app's account settings web view in with the app session, like NextAuth", async () => {
        const user = await createUser();
        const phone = await appSession(user.id);
        // WebViewModal puts the app session in the cookie NextAuth read
        const browser = createBrowser(server.origin);
        browser.jar.set(`__Secure-${LEGACY_COOKIE}`, phone);

        expect((await getSession(browser)).body?.user?.id).toBe(
          String(user.id)
        );
        expect(await browserIsSignedIn(browser)).toBe(true);
        expect(Array.from(browser.jar.keys())).toEqual([
          `__Secure-${LEGACY_COOKIE}`,
        ]);

        // Signing out in the app signs the web view out too
        await call(sessionRoute, { ...bearer(phone), method: "DELETE" });
        expect((await getSession(browser)).body).toBeNull();
        expect(await browserIsSignedIn(browser)).toBe(false);
      });

      it("only server-side session checks don't start sessions", async () => {
        const user = await createUser();
        const nextAuthCookie = await legacyWebSession(user.id);
        const before = await prisma.session.count({
          where: { userId: user.id },
        });

        expect(await isSignedIn(legacyCookie(nextAuthCookie))).toBe(true);
        expect(await isSignedIn(legacyCookie(nextAuthCookie))).toBe(true);

        expect(await prisma.session.count({ where: { userId: user.id } })).toBe(
          before
        );
      });
    });
  }
);
