import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import crypto from "crypto";
import bcrypt from "bcrypt";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  Browser,
  SESSION_COOKIE,
  createBrowser,
  createWebSession,
  startAuthServer,
} from "./authTestServer";

// Edge cases around the switch to Better Auth: proxies, providers with odd or
// missing settings, and tokens from before. They run the real /api/v1/auth
// route against a real database (DATABASE_URL) and the OpenID Connect
// provider below.

vi.mock("next-i18next.config", () => ({
  i18n: { locales: ["en"] },
}));

const PASSWORD = "Edge-cases-passw0rd";
const LEGACY_COOKIE = "next-auth.session-token";

let prisma: typeof import("@linkwarden/prisma").prisma;
let server: Awaited<ReturnType<typeof startAuthServer>>;
const createdUserIds: number[] = [];
const servers: { close: () => Promise<void> }[] = [];

// Its token endpoint can insist on client_secret_post, the only method some
// providers (Twitch) list
type ProviderConfig = { tokenAuth: "any" | "post" };
let providerConfig: ProviderConfig = { tokenAuth: "any" };
let providerUrl: string;
let providerServer: http.Server;
let nextIdentity: Record<string, unknown> | null = null;

async function startProvider() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: "k",
    alg: "RS256",
    use: "sig",
  };
  const codes = new Map<string, { identity: any; clientId: string }>();
  const readBody = (req: http.IncomingMessage) =>
    new Promise<string>((resolve) => {
      let data = "";
      req.on("data", (chunk) => (data += chunk));
      req.on("end", () => resolve(data));
    });
  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  providerServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", providerUrl);

    if (url.pathname === "/.well-known/openid-configuration")
      return json(res, 200, {
        issuer: providerUrl,
        authorization_endpoint: `${providerUrl}/authorize`,
        token_endpoint: `${providerUrl}/token`,
        userinfo_endpoint: `${providerUrl}/userinfo`,
        jwks_uri: `${providerUrl}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported:
          providerConfig.tokenAuth === "post"
            ? ["client_secret_post"]
            : ["client_secret_basic", "client_secret_post"],
      });

    if (url.pathname === "/jwks") return json(res, 200, { keys: [jwk] });

    if (url.pathname === "/authorize") {
      const code = crypto.randomBytes(16).toString("hex");
      codes.set(code, {
        identity: nextIdentity,
        clientId: url.searchParams.get("client_id") as string,
      });
      const redirect = new URL(url.searchParams.get("redirect_uri") as string);
      redirect.searchParams.set("code", code);
      redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
      res.writeHead(302, { Location: redirect.toString() });
      return res.end();
    }

    if (url.pathname === "/token" && req.method === "POST") {
      const params = new URLSearchParams(await readBody(req));

      if (providerConfig.tokenAuth === "post" && !params.has("client_secret"))
        return json(res, 401, { error: "invalid_client" });

      const grant = codes.get(params.get("code") ?? "");

      if (!grant) return json(res, 400, { error: "invalid_grant" });

      codes.delete(params.get("code") ?? "");

      const idToken = await new SignJWT({ ...grant.identity })
        .setProtectedHeader({ alg: "RS256", kid: "k" })
        .setIssuer(providerUrl)
        .setAudience(grant.clientId)
        .setSubject(grant.identity.sub)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);

      return json(res, 200, {
        access_token: `at-${grant.identity.sub}`,
        token_type: "Bearer",
        expires_in: 300,
        id_token: idToken,
      });
    }

    if (url.pathname === "/userinfo") return json(res, 200, nextIdentity ?? {});

    json(res, 404, {});
  });

  await new Promise<void>((resolve) =>
    providerServer.listen(0, "127.0.0.1", () => resolve())
  );

  providerUrl = `http://127.0.0.1:${
    (providerServer.address() as AddressInfo).port
  }`;
}

// Clicks the provider's button and follows the redirects back
async function ssoSignIn(
  browser: Browser,
  origin: string,
  identity: Record<string, unknown>
) {
  nextIdentity = identity;

  const started = await browser.request("/api/v1/auth/sign-in/social", {
    json: {
      provider: "oidc",
      callbackURL: "/dashboard",
      errorCallbackURL: "/login",
    },
  });

  if (started.status !== 200 || !started.body?.url)
    return { location: null, error: `start ${started.status}` };

  const authorized = await fetch(started.body.url, { redirect: "manual" });
  const callback = new URL(authorized.headers.get("location") as string);
  const finished = await browser.request(callback.pathname + callback.search);
  const location = new URL(finished.location ?? "/", origin);

  return {
    location: location.pathname,
    error: location.searchParams.get("error"),
  };
}

async function createUser(data: Record<string, unknown> = {}) {
  const username = `edge-${Date.now()}-${crypto
    .randomBytes(3)
    .toString("hex")}`;
  const user = await prisma.user.create({
    data: {
      username,
      password: bcrypt.hashSync(PASSWORD, 4),
      emailVerified: new Date(),
      ...data,
    },
  });

  createdUserIds.push(user.id);

  return user;
}

const baseEnv = () => {
  vi.stubEnv("NEXTAUTH_SECRET", "edge-cases-secret-value");
  vi.stubEnv("BETTER_AUTH_SECRET", "");
  vi.stubEnv("BETTER_AUTH_URL", "");
  vi.stubEnv("AUTH_SECRET", "");
  vi.stubEnv("STRIPE_SECRET_KEY", "");
  vi.stubEnv("EMAIL_FROM", "");
  vi.stubEnv("EMAIL_SERVER", "");
  vi.stubEnv("NEXT_PUBLIC_EMAIL_PROVIDER", "");
  vi.stubEnv("DISABLE_NEW_SSO_USERS", "");
  vi.stubEnv("NEXT_PUBLIC_CREDENTIALS_ENABLED", "true");
  vi.stubEnv("NEXT_PUBLIC_APPLE_ENABLED", "");
  vi.stubEnv("NEXT_PUBLIC_GITHUB_ENABLED", "");
};

// The status of a request, or 0 when the handler never answered: the test
// server leaves a request open when the auth handler throws, where Next would
// answer 500
async function statusWithin(url: string, init: RequestInit = {}) {
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });

    await response.text();

    return response.status;
  } catch {
    return 0;
  }
}

// A fresh copy of the auth modules with the env set now, as a restarted server would load them
async function restartedServer(env: Record<string, string>) {
  vi.resetModules();

  const restarted = await startAuthServer(env);

  servers.push(restarted);

  return restarted;
}

describe.skipIf(!process.env.DATABASE_URL)("auth edge cases", () => {
  beforeAll(async () => {
    await startProvider();
    baseEnv();
    server = await startAuthServer({
      NEXT_PUBLIC_OIDC_ENABLED: "true",
      OIDC_CLIENT_ID: "edge-client",
      OIDC_CLIENT_SECRET: "edge-client-secret",
      OIDC_WELLKNOWN_URL: `${providerUrl}/.well-known/openid-configuration`,
    });
    servers.push(server);
    prisma = (await import("@linkwarden/prisma")).prisma;
  });

  afterAll(async () => {
    for (const s of servers) await s.close();

    await new Promise<void>(
      (resolve) => providerServer?.close(() => resolve())
    );

    if (prisma) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      await prisma.$disconnect();
    }

    vi.unstubAllEnvs();
  });

  describe("behind proxies", () => {
    it("keeps the auth routes up when a proxy chain sends X-Forwarded-Proto twice", async () => {
      expect(
        await statusWithin(`${server.origin}/api/v1/auth/session`, {
          headers: { "x-forwarded-proto": "https" },
        })
      ).toBe(200);

      // Node joins a repeated header with ", "
      for (const path of [
        "/api/v1/auth/session",
        "/api/v1/auth/get-session",
        "/api/v1/auth/csrf",
      ]) {
        const status = await statusWithin(`${server.origin}${path}`, {
          headers: { "x-forwarded-proto": "https, https" },
        });

        expect(status, path).toBe(200);
      }
    });

    it("keeps a signed in browser signed in when a proxy chain sends X-Forwarded-Proto twice", async () => {
      const verifyToken = (await import("@/lib/api/verifyToken")).default;
      const user = await createUser();
      const browser = createBrowser(server.origin);

      const signedIn = await browser.request(
        "/api/v1/auth/sign-in/credentials",
        {
          json: { username: user.username, password: PASSWORD },
          headers: { "x-forwarded-proto": "http, https" },
        }
      );
      expect(signedIn.status).toBe(200);

      const pageLoad = await browser.request("/api/v1/auth/get-session", {
        headers: { "x-forwarded-proto": "https, https" },
      });
      expect(pageLoad.body?.user?.id).toBe(String(user.id));

      // What every API route checks
      const { headers, cookies } = await createWebSession(user.id);
      const token = await verifyToken({
        req: {
          headers: { ...headers, "x-forwarded-proto": "https, https" },
          cookies,
        },
      });
      expect(token).toMatchObject({ id: user.id, source: "session" });
    });
  });

  describe("tokens from before Better Auth", () => {
    it("signing out after a NextAuth cookie was carried over also ends that cookie, as NextAuth's sign-out did", async () => {
      const { encodeLegacyToken } = await import("./legacyToken");
      const verifyToken = (await import("@/lib/api/verifyToken")).default;
      const user = await createUser();
      const legacy = await encodeLegacyToken({
        token: {
          id: user.id,
          sessionId: crypto.randomUUID(),
          sessionVersion: 0,
        },
      });
      const asCookie = {
        headers: { cookie: `${LEGACY_COOKIE}=${legacy}` },
        cookies: { [LEGACY_COOKIE]: legacy },
      };
      expect(typeof (await verifyToken({ req: asCookie }))).toBe("object");

      const browser = createBrowser(server.origin);
      browser.jar.set(LEGACY_COOKIE, legacy);

      const swapped = await browser.request("/api/v1/auth/get-session");
      expect(swapped.body?.user?.id).toBe(String(user.id));
      expect(swapped.body?.user).not.toHaveProperty("password");
      expect(browser.jar.has(SESSION_COOKIE)).toBe(true);

      // A copy of the cookie taken before the page load can't start a session of its own
      const copy = createBrowser(server.origin);
      copy.jar.set(LEGACY_COOKIE, legacy);
      expect((await copy.request("/api/v1/auth/get-session")).body).toBeNull();
      expect(typeof (await verifyToken({ req: asCookie }))).toBe("string");

      const signedOut = await browser.request("/api/v1/auth/sign-out", {
        json: {},
      });
      expect(signedOut.status).toBe(200);
      expect(typeof (await verifyToken({ req: asCookie }))).toBe("string");
      expect(await prisma.session.count({ where: { userId: user.id } })).toBe(
        0
      );
    });

    it("stores nothing for an app session in a web view's cookie, and revoking it signs the web view out", async () => {
      const createSession = (
        await import("@/lib/api/controllers/session/createSession")
      ).default;
      const user = await createUser();
      const appToken = (await createSession(user.id, "Phone")).response as {
        token: string;
      };
      const webView = createBrowser(server.origin);
      webView.jar.set(LEGACY_COOKIE, appToken.token);

      for (let i = 0; i < 5; i++) {
        const response = await webView.request("/api/v1/auth/get-session");

        expect(response.status).toBe(200);
        expect(response.body?.user?.id).toBe(String(user.id));
      }

      // Like NextAuth, the web view keeps using the app session itself
      expect(Array.from(webView.jar.keys())).toEqual([LEGACY_COOKIE]);
      expect(await prisma.session.count({ where: { userId: user.id } })).toBe(
        0
      );

      await prisma.accessToken.updateMany({
        where: { userId: user.id },
        data: { revoked: true },
      });

      expect(
        (await webView.request("/api/v1/auth/get-session")).body
      ).toBeNull();
    });
  });

  describe("SSO", () => {
    it("links an SSO login to the account whose email has an underscore, not a look-alike", async () => {
      const prefix = `edge${Date.now()}`;
      // "_" matches any one character in a LIKE pattern
      const lookAlike = await createUser({ email: `${prefix}-jxdoe@sso.test` });
      const owner = await createUser({ email: `${prefix}-j_doe@sso.test` });

      const result = await ssoSignIn(
        createBrowser(server.origin),
        server.origin,
        {
          sub: `edge-${crypto.randomUUID()}`,
          email: owner.email,
          email_verified: true,
          name: "J Doe",
        }
      );

      expect(result).toEqual({ location: "/dashboard", error: null });
      expect(await prisma.account.count({ where: { userId: owner.id } })).toBe(
        1
      );
      expect(
        await prisma.account.count({ where: { userId: lookAlike.id } })
      ).toBe(0);
    });

    it("sends the client secret in the body to a provider whose discovery only allows client_secret_post", async () => {
      const either = await ssoSignIn(
        createBrowser(server.origin),
        server.origin,
        {
          sub: `edge-${crypto.randomUUID()}`,
          email: `edge-post-either-${Date.now()}@sso.test`,
          email_verified: true,
        }
      );
      expect(either).toEqual({ location: "/dashboard", error: null });

      // A server started after the provider changed its discovery document
      providerConfig = { tokenAuth: "post" };

      try {
        const restarted = await restartedServer({
          NEXT_PUBLIC_OIDC_ENABLED: "true",
          OIDC_CLIENT_ID: "edge-client",
          OIDC_CLIENT_SECRET: "edge-client-secret",
          OIDC_WELLKNOWN_URL: `${providerUrl}/.well-known/openid-configuration`,
        });
        const result = await ssoSignIn(
          createBrowser(restarted.origin),
          restarted.origin,
          {
            sub: `edge-${crypto.randomUUID()}`,
            email: `edge-post-${Date.now()}@sso.test`,
            email_verified: true,
          }
        );

        expect(result).toEqual({ location: "/dashboard", error: null });
      } finally {
        providerConfig = { tokenAuth: "any" };
        await prisma.user.deleteMany({
          where: { email: { startsWith: "edge-post-" } },
        });
      }
    });

    it("finds the provider when OIDC_WELLKNOWN_URL is the issuer, which NextAuth (openid-client) completed itself", async () => {
      const restarted = await restartedServer({
        NEXT_PUBLIC_OIDC_ENABLED: "true",
        OIDC_CLIENT_ID: "edge-client",
        OIDC_CLIENT_SECRET: "edge-client-secret",
        OIDC_WELLKNOWN_URL: providerUrl,
      });

      const started = await createBrowser(restarted.origin).request(
        "/api/v1/auth/sign-in/social",
        { json: { provider: "oidc", callbackURL: "/dashboard" } }
      );

      expect(started.status).toBe(200);
      expect(started.body?.url).toContain(`${providerUrl}/authorize`);
    });

    it("gives a login 10 minutes at the provider", async () => {
      const started = await createBrowser(server.origin).request(
        "/api/v1/auth/sign-in/social",
        { json: { provider: "oidc", callbackURL: "/dashboard" } }
      );
      const stateCookie = started.setCookies.find((header) =>
        header.startsWith("better-auth.state=")
      );

      expect(stateCookie).toMatch(/Max-Age=600/i);
    });

    it("won't sign in with a provider's ID token in place of the redirect", async () => {
      const response = await createBrowser(server.origin).request(
        "/api/v1/auth/sign-in/social",
        {
          json: {
            provider: "oidc",
            idToken: { token: "an-id-token" },
          },
        }
      );

      expect(response.status).toBe(400);
      expect(response.setCookies).toEqual([]);
    });

    it("doesn't turn away Apple's form_post callback because the browser holds a cross-site cookie", async () => {
      // Without a cookie it's passed on to the GET callback
      const withoutCookie = await createBrowser(server.origin).request(
        "/api/v1/auth/callback/apple",
        {
          form: { code: "code", state: "state" },
          headers: { origin: "https://appleid.apple.com" },
        }
      );
      expect(withoutCookie.status).toBe(302);

      const restarted = await restartedServer({
        NEXT_PUBLIC_OIDC_ENABLED: "",
        NEXT_PUBLIC_APPLE_ENABLED: "true",
        APPLE_CLIENT_ID: "app.linkwarden.test",
        APPLE_TEAM_ID: "TEAMID1234",
        APPLE_KEY_ID: "KEYID12345",
        APPLE_PRIVATE_KEY: crypto
          .generateKeyPairSync("ec", { namedCurve: "P-256" })
          .privateKey.export({ type: "pkcs8", format: "pem" }) as string,
      });

      // Cookies like Cloudflare's __cf_bm (SameSite=None) come along with it
      const response = await createBrowser(restarted.origin).request(
        "/api/v1/auth/callback/apple",
        {
          form: { code: "code", state: "state" },
          headers: {
            origin: "https://appleid.apple.com",
            cookie: "__cf_bm=abc",
          },
        }
      );
      expect(response.status).toBe(302);

      // Other sites are still turned away
      const elsewhere = await createBrowser(restarted.origin).request(
        "/api/v1/auth/callback/apple",
        {
          form: { code: "code", state: "state" },
          headers: { origin: "https://evil.example", cookie: "__cf_bm=abc" },
        }
      );
      expect(elsewhere.status).toBe(403);
    });
  });

  describe("providers with missing settings", () => {
    it("keeps password sign-in and the session check working when one SSO provider has no client secret", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const user = await createUser();

      try {
        const restarted = await restartedServer({
          NEXT_PUBLIC_OIDC_ENABLED: "",
          NEXT_PUBLIC_GITHUB_ENABLED: "true",
          GITHUB_ID: "github-client-id",
          GITHUB_SECRET: "",
        });

        expect(
          await statusWithin(`${restarted.origin}/api/v1/auth/session`)
        ).toBe(200);

        const signedIn = await statusWithin(
          `${restarted.origin}/api/v1/auth/sign-in/credentials`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: restarted.origin,
            },
            body: JSON.stringify({
              username: user.username,
              password: PASSWORD,
            }),
          }
        );
        expect(signedIn).toBe(200);

        // Its button says the sign-in couldn't start
        const started = await createBrowser(restarted.origin).request(
          "/api/v1/auth/sign-in/social",
          { json: { provider: "github", callbackURL: "/dashboard" } }
        );
        expect(started.status).toBe(404);

        expect(errors).toHaveBeenCalledWith(
          "Sign-in with GitHub is turned off: its client secret isn't set."
        );
      } finally {
        errors.mockRestore();
        vi.stubEnv("NEXT_PUBLIC_GITHUB_ENABLED", "");
      }
    });

    it("keeps the API up when Apple is turned on without its settings", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        vi.stubEnv("NEXT_PUBLIC_APPLE_ENABLED", "true");
        vi.stubEnv("APPLE_CLIENT_ID", "");
        vi.stubEnv("APPLE_ID", "");
        vi.resetModules();

        // Every API route that checks a token (Bearer included) loads this module
        const loaded = await import("@/lib/api/verifyToken").catch(
          (error: Error) => error
        );
        expect(loaded).not.toBeInstanceOf(Error);

        const { auth } = await import("@/lib/api/auth");
        await expect(auth.$context).resolves.toBeTruthy();

        expect(errors).toHaveBeenCalledWith(
          "Sign-in with Apple is turned off: Apple client ID is not configured."
        );
      } finally {
        errors.mockRestore();
        vi.stubEnv("NEXT_PUBLIC_APPLE_ENABLED", "");
      }
    });
  });

  describe("sessions", () => {
    it("clears a user's expired sessions when a new one starts", async () => {
      const user = await createUser();
      const expired = await prisma.session.create({
        data: {
          token: crypto.randomBytes(16).toString("hex"),
          userId: user.id,
          expiresAt: new Date(Date.now() - 60_000),
        },
      });
      const live = await prisma.session.create({
        data: {
          token: crypto.randomBytes(16).toString("hex"),
          userId: user.id,
          expiresAt: new Date(Date.now() + 60 * 60_000),
        },
      });

      const signedIn = await createBrowser(server.origin).request(
        "/api/v1/auth/sign-in/credentials",
        { json: { username: user.username, password: PASSWORD } }
      );
      expect(signedIn.status).toBe(200);

      const left = await prisma.session.findMany({
        where: { userId: user.id },
        select: { id: true },
      });
      expect(left.map(({ id }) => id)).not.toContain(expired.id);
      expect(left.map(({ id }) => id)).toContain(live.id);
      expect(left).toHaveLength(2);
    });

    it("doesn't let NextAuth's CSRF route be cached", async () => {
      const response = await createBrowser(server.origin).request(
        "/api/v1/auth/csrf"
      );

      expect(response.headers.get("cache-control")).toBe("no-store");
    });
  });
});
