import { afterAll, describe, expect, it, vi } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import bcrypt from "bcrypt";
import { createBrowser } from "./authTestServer";
import {
  NEXTAUTH_FIXTURE_SECRET,
  nextAuthTokens,
} from "./nextAuthTokenFixtures";

// Boots the real auth route under each set of env var names a self-hoster
// can have, against a real database (DATABASE_URL)

vi.mock("next-i18next.config", () => ({
  i18n: { locales: ["en"] },
}));

const NAMES = [
  "AUTH_SECRET",
  "AUTH_URL",
  "NEXTAUTH_SECRET",
  "NEXTAUTH_URL",
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_URL",
  "VERCEL",
];
const PASSWORD = "Env-names-passw0rd";
const SECURE_SESSION_COOKIE = "__Secure-better-auth.session_token";

const servers: http.Server[] = [];
const cleanups: (() => Promise<void>)[] = [];

const call = async (handler: any, request: Record<string, unknown> = {}) => {
  const state = { status: 200, body: undefined as any };
  const res: any = {
    status(code: number) {
      state.status = code;
      return res;
    },
    getHeader: () => undefined,
    setHeader: () => res,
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
    { method: "GET", query: {}, headers: {}, cookies: {}, ...request },
    res
  );

  return state;
};

async function boot(env: (origin: string) => Record<string, string>) {
  vi.resetModules();
  vi.unstubAllEnvs();
  for (const name of NAMES) vi.stubEnv(name, "");
  vi.stubEnv("STRIPE_SECRET_KEY", "");
  vi.stubEnv("NEXT_PUBLIC_DEMO", "false");
  vi.stubEnv("EMAIL_FROM", "");
  vi.stubEnv("EMAIL_SERVER", "");

  let handler: ((req: any, res: any) => unknown) | undefined;
  const server = http.createServer((req, res) => handler?.(req, res));
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );
  servers.push(server);

  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [name, value] of Object.entries(env(origin)))
    vi.stubEnv(name, value);

  handler = (await import("@/pages/api/v1/auth/[...all]")).default;

  const prisma = (await import("@linkwarden/prisma")).prisma;
  const createSession = (await import("../controllers/session/createSession"))
    .default;
  const meRoute = (await import("@/pages/api/v1/users/me")).default;
  const { decodeLegacyToken } = await import("./legacyToken");
  const ids: number[] = [];

  cleanups.push(async () => {
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  const createUser = async () => {
    const suffix = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const user = await prisma.user.create({
      data: {
        username: `env_names_${suffix}`,
        email: `env_names_${suffix}@example.com`,
        emailVerified: new Date(),
        password: bcrypt.hashSync(PASSWORD, 4),
      },
    });
    ids.push(user.id);
    return user;
  };

  const isSignedIn = async (token: string) =>
    (
      await call(meRoute, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status === 200;

  return { origin, createUser, createSession, decodeLegacyToken, isSignedIn };
}

type App = Awaited<ReturnType<typeof boot>>;

// A browser sign-in, then an app session token like the mobile app gets
async function signInBothWays(app: App, browserOrigin = app.origin) {
  const user = await app.createUser();
  const browser = createBrowser(app.origin);

  const signedIn = await browser.request("/api/v1/auth/sign-in/credentials", {
    json: { username: user.username, password: PASSWORD },
    headers: { origin: browserOrigin },
  });

  const session = await browser.request("/api/v1/auth/get-session");

  let appToken: string | undefined;
  let appTokenError: string | undefined;
  try {
    appToken = (
      (await app.createSession(user.id, "Phone")).response as { token: string }
    ).token;
  } catch (error) {
    appTokenError = (error as Error).message;
  }

  return {
    user,
    signInStatus: signedIn.status,
    setCookies: signedIn.setCookies,
    sessionUserId: session.body?.user?.id,
    appToken,
    appTokenError,
    appTokenWorks: appToken ? await app.isSignedIn(appToken) : false,
  };
}

describe.skipIf(!process.env.DATABASE_URL)("auth env var names", () => {
  afterAll(async () => {
    for (const cleanup of cleanups) await cleanup();
    for (const server of servers)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
  });

  it("keeps an older install with only NEXTAUTH_SECRET and NEXTAUTH_URL working", async () => {
    const app = await boot((origin) => ({
      NEXTAUTH_SECRET: NEXTAUTH_FIXTURE_SECRET,
      NEXTAUTH_URL: `${origin}/api/v1/auth`,
    }));
    const result = await signInBothWays(app);

    expect(result.signInStatus).toBe(200);
    expect(result.sessionUserId).toBe(String(result.user.id));
    expect(result.appTokenWorks).toBe(true);
    expect(await app.decodeLegacyToken(nextAuthTokens.apiKey)).toMatchObject({
      id: 4242,
    });
  });

  it("works on a new install with only AUTH_SECRET and AUTH_URL", async () => {
    const app = await boot((origin) => ({
      AUTH_SECRET: "env-names-new-install-secret",
      AUTH_URL: origin,
    }));
    const result = await signInBothWays(app);

    expect(result.signInStatus).toBe(200);
    expect(result.sessionUserId).toBe(String(result.user.id));
    expect(result.appTokenWorks).toBe(true);
  });

  it("takes AUTH_URL with NEXTAUTH_URL's /api/v1/auth ending", async () => {
    const app = await boot((origin) => ({
      AUTH_SECRET: "env-names-path-secret",
      AUTH_URL: `${origin}/api/v1/auth`,
    }));
    const result = await signInBothWays(app);

    expect(result.signInStatus).toBe(200);
    expect(result.sessionUserId).toBe(String(result.user.id));
  });

  it("marks the session cookie secure for an https AUTH_URL", async () => {
    const app = await boot(() => ({
      AUTH_SECRET: "env-names-https-secret",
      AUTH_URL: "https://links.example.test",
    }));
    const result = await signInBothWays(app, "https://links.example.test");

    expect(result.signInStatus).toBe(200);
    const cookie = result.setCookies.find((header) =>
      header.startsWith(`${SECURE_SESSION_COOKIE}=`)
    );
    expect(cookie).toMatch(/;\s*Secure/i);
  });

  it("trusts only AUTH_URL's origin for signed-in requests", async () => {
    const app = await boot(() => ({
      AUTH_SECRET: "env-names-origin-secret",
      AUTH_URL: "https://links.example.test/api/v1/auth",
    }));
    const user = await app.createUser();
    const browser = createBrowser(app.origin);
    await browser.request("/api/v1/auth/sign-in/credentials", {
      json: { username: user.username, password: PASSWORD },
      headers: { origin: "https://links.example.test" },
    });
    expect(browser.jar.size).toBeGreaterThan(0);

    const fromElsewhere = await browser.request("/api/v1/auth/sign-out", {
      json: {},
      headers: { origin: "https://evil.example.test" },
    });
    expect(fromElsewhere.status).toBe(403);

    const fromItself = await browser.request("/api/v1/auth/sign-out", {
      json: {},
      headers: { origin: "https://links.example.test" },
    });
    expect(fromItself.status).toBe(200);
  });

  it("signs new tokens with AUTH_SECRET and still reads NEXTAUTH_SECRET's old ones", async () => {
    const app = await boot((origin) => ({
      AUTH_SECRET: "env-names-moved-secret",
      NEXTAUTH_SECRET: NEXTAUTH_FIXTURE_SECRET,
      NEXTAUTH_URL: `${origin}/api/v1/auth`,
    }));
    const result = await signInBothWays(app);

    expect(result.signInStatus).toBe(200);
    expect(result.appTokenWorks).toBe(true);
    expect(await app.decodeLegacyToken(nextAuthTokens.apiKey)).toMatchObject({
      id: 4242,
    });

    // The token made just now outlives removing the old name
    vi.stubEnv("NEXTAUTH_SECRET", "");
    expect(await app.isSignedIn(result.appToken!)).toBe(true);
    expect(await app.decodeLegacyToken(nextAuthTokens.apiKey)).toBeNull();
  });

  it("no longer reads BETTER_AUTH_SECRET or BETTER_AUTH_URL", async () => {
    const app = await boot((origin) => ({
      BETTER_AUTH_SECRET: NEXTAUTH_FIXTURE_SECRET,
      BETTER_AUTH_URL: origin,
    }));
    const result = await signInBothWays(app);

    expect(result.appToken).toBeUndefined();
    expect(result.appTokenError).toMatch(/AUTH_SECRET/);
    expect(await app.decodeLegacyToken(nextAuthTokens.apiKey)).toBeNull();
  });
});
