import { APIRequestContext, PlaywrightWorkerArgs } from "@playwright/test";
import { hkdfSync, randomUUID } from "crypto";
import { EncryptJWT } from "jose";
import { expect, test } from "../../index";
import { createUser } from "@/e2e/data/api";

// Black-box checks of what scripts, health checks and browsers signed in before
// an update rely on. They only use HTTP and NextAuth's token format (made here
// from scratch), so they run against an older server just the same.

const password = "password";
const secret = process.env.NEXTAUTH_SECRET;

// NextAuth v4's JWE: A256GCM with a key derived from the secret
async function nextAuthToken(payload: Record<string, unknown>, maxAge = 3600) {
  const key = new Uint8Array(
    hkdfSync(
      "sha256",
      secret as string,
      "",
      "NextAuth.js Generated Encryption Key",
      32
    )
  );
  const now = Math.floor(Date.now() / 1000);
  return new EncryptJWT(payload)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuedAt(now)
    .setExpirationTime(now + maxAge)
    .setJti(randomUUID())
    .encrypt(key);
}

async function contextWithCookie(
  playwright: PlaywrightWorkerArgs["playwright"],
  name: string,
  value: string
) {
  const baseURL = test.info().project.use.baseURL as string;
  const { hostname } = new URL(baseURL);
  return playwright.request.newContext({
    baseURL,
    storageState: {
      cookies: [
        {
          name,
          value,
          domain: hostname,
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
      ],
      origins: [],
    },
  });
}

async function scriptSignIn(context: APIRequestContext, username: string) {
  const csrf = await context.get("/api/v1/auth/csrf");
  expect(csrf.status()).toBe(200);
  const { csrfToken } = await csrf.json();
  const signedIn = await context.post("/api/v1/auth/callback/credentials", {
    form: { username, password, csrfToken, callbackUrl: "/", json: "true" },
  });
  expect(signedIn.status()).toBe(200);
  return csrfToken as string;
}

test.describe("Auth compatibility", { tag: "@login" }, () => {
  test("NextAuth's csrf, credentials callback, session and signout routes work for scripts", async ({
    playwright,
    request,
  }) => {
    const user = await createUser(request, "compat-script");
    const context = await playwright.request.newContext({
      baseURL: test.info().project.use.baseURL,
    });

    const csrfToken = await scriptSignIn(context, user.username);

    const session = await context.get("/api/v1/auth/session");
    expect(session.status()).toBe(200);
    const body = await session.json();
    expect(body.user.id).toBe(user.id);
    expect(typeof body.expires).toBe("string");
    expect((await context.get("/api/v1/users/me")).status()).toBe(200);

    const signedOut = await context.post("/api/v1/auth/signout", {
      form: { csrfToken, callbackUrl: "/login", json: "true" },
    });
    expect(signedOut.status()).toBe(200);
    expect(await (await context.get("/api/v1/auth/session")).json()).toEqual(
      {}
    );
    expect((await context.get("/api/v1/users/me")).status()).toBe(401);
    await context.dispose();
  });

  test("the session check health checks call answers {} when signed out", async ({
    request,
  }) => {
    const response = await request.get("/api/v1/auth/session");
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({});
  });

  test("a proxy that sends X-Forwarded-Proto twice doesn't break the auth routes", async ({
    request,
  }) => {
    // Node joins repeated headers with ", ", which some proxy chains send
    for (const path of ["/api/v1/auth/session", "/api/v1/auth/csrf"]) {
      const response = await request.get(path, {
        headers: { "X-Forwarded-Proto": "https, https" },
      });
      expect(response.status(), path).toBeLessThan(500);
    }
  });

  test("an app session works as Bearer and as a cookie, and DELETE /api/v1/session ends it", async ({
    playwright,
    request,
  }) => {
    const user = await createUser(request, "compat-app");

    expect(
      (
        await request.get("/api/v1/users/me", {
          headers: { Authorization: `Bearer ${user.token}` },
        })
      ).status()
    ).toBe(200);

    const asCookie = await contextWithCookie(
      playwright,
      "next-auth.session-token",
      user.token
    );
    expect((await asCookie.get("/api/v1/users/me")).status()).toBe(200);
    await asCookie.dispose();

    const revoked = await request.delete("/api/v1/session", {
      headers: { Authorization: `Bearer ${user.token}` },
    });
    expect(revoked.status()).toBe(200);
    expect(
      (
        await request.get("/api/v1/users/me", {
          headers: { Authorization: `Bearer ${user.token}` },
        })
      ).status()
    ).toBe(401);
  });

  test.describe("tokens in NextAuth's format", () => {
    test.skip(!secret, "needs the server's NEXTAUTH_SECRET");

    test("are refused when expired or made with another secret", async ({
      request,
    }) => {
      const user = await createUser(request, "compat-refused");

      const expired = await nextAuthToken(
        { id: user.id, sessionId: randomUUID(), sessionVersion: 0 },
        -60
      );
      expect(
        (
          await request.get("/api/v1/users/me", {
            headers: { Authorization: `Bearer ${expired}` },
          })
        ).status()
      ).toBe(401);

      const key = new Uint8Array(
        hkdfSync(
          "sha256",
          "another-secret-entirely",
          "",
          "NextAuth.js Generated Encryption Key",
          32
        )
      );
      const forged = await new EncryptJWT({ id: user.id, sessionVersion: 0 })
        .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
        .setIssuedAt()
        .setExpirationTime("1h")
        .setJti(randomUUID())
        .encrypt(key);
      expect(
        (
          await request.get("/api/v1/users/me", {
            headers: { Authorization: `Bearer ${forged}` },
          })
        ).status()
      ).toBe(401);
    });

    test("a browser signed in before the update keeps working, and signing out kills every copy of its cookie", async ({
      playwright,
      request,
    }) => {
      const user = await createUser(request, "compat-web");
      // What NextAuth put in a web session cookie
      const cookie = await nextAuthToken({
        id: user.id,
        sessionId: randomUUID(),
        sessionVersion: 0,
      });

      const browser = await contextWithCookie(
        playwright,
        "next-auth.session-token",
        cookie
      );
      expect((await browser.get("/api/v1/users/me")).status()).toBe(200);

      // A page load checks the session, then the person signs out
      const session = await browser.get("/api/v1/auth/session");
      expect((await session.json()).user.id).toBe(user.id);
      const { csrfToken } = await (
        await browser.get("/api/v1/auth/csrf")
      ).json();
      const signedOut = await browser.post("/api/v1/auth/signout", {
        form: { csrfToken, callbackUrl: "/login", json: "true" },
      });
      expect(signedOut.status()).toBe(200);
      expect((await browser.get("/api/v1/users/me")).status()).toBe(401);
      await browser.dispose();

      // Someone who copied the cookie before the sign-out
      const copy = await contextWithCookie(
        playwright,
        "next-auth.session-token",
        cookie
      );
      expect((await copy.get("/api/v1/users/me")).status()).toBe(401);
      expect(
        (
          await request.get("/api/v1/users/me", {
            headers: { Authorization: `Bearer ${cookie}` },
          })
        ).status()
      ).toBe(401);
      await copy.dispose();
    });
  });
});
