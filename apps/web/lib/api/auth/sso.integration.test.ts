import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ChildProcess, spawn } from "child_process";
import net from "net";
import path from "path";
import bcrypt from "bcrypt";
import crypto from "crypto";
import {
  Browser,
  SESSION_COOKIE,
  createBrowser,
  startAuthServer,
} from "./authTestServer";

// SSO logins through Better Auth and the generic OIDC provider, against the
// e2e test identity provider (e2e/support/oidc-provider.mjs) and a real
// database (DATABASE_URL).

vi.mock("next-i18next.config", () => ({
  i18n: { locales: ["en"] },
}));

const PASSWORD = "Passw0rd-for-sso";

let prisma: typeof import("@linkwarden/prisma").prisma;
let meRoute: typeof import("@/pages/api/v1/users/me").default;
let server: Awaited<ReturnType<typeof startAuthServer>>;
let provider: ChildProcess;
let providerUrl: string;

const createdEmails: string[] = [];

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

async function startProvider() {
  const port = await freePort();
  providerUrl = `http://127.0.0.1:${port}`;
  provider = spawn(
    process.execPath,
    [
      path.resolve(__dirname, "../../../e2e/support/oidc-provider.mjs"),
      String(port),
    ],
    { stdio: ["ignore", "pipe", "inherit"] }
  );

  await new Promise<void>((resolve, reject) => {
    provider.stdout!.on("data", (data) => {
      if (String(data).includes("listening")) resolve();
    });
    provider.on("exit", reject);
  });
}

const uniqueEmail = (label: string) => {
  const email = `${label}-${Date.now()}-${crypto
    .randomBytes(3)
    .toString("hex")}@sso.test`;
  createdEmails.push(email.toLowerCase());
  return email;
};

type Identity = {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  preferred_username?: string;
};

// Clicks the provider's button on the login page and follows every redirect
async function ssoSignIn(browser: Browser, identity: Identity) {
  await fetch(`${providerUrl}/__identity`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(identity),
  });

  const started = await browser.request("/api/v1/auth/sign-in/social", {
    json: {
      provider: "oidc",
      callbackURL: "/dashboard",
      errorCallbackURL: "/login",
    },
  });
  expect(started.status).toBe(200);

  const authorized = await fetch(started.body.url, { redirect: "manual" });
  const callback = new URL(authorized.headers.get("location") as string);
  const finished = await browser.request(callback.pathname + callback.search);

  const location = new URL(finished.location ?? "/", server.origin);

  return {
    location: location.pathname,
    error: location.searchParams.get("error"),
  };
}

const signedInUser = async (browser: Browser) => {
  const me = await new Promise<{ status: number; body: any }>((resolve) => {
    const state = { status: 200, body: undefined as any };
    const res: any = {
      status(code: number) {
        state.status = code;
        return res;
      },
      setHeader: () => res,
      json(body: any) {
        state.body = body;
        resolve(state);
        return res;
      },
    };

    meRoute(
      { method: "GET", query: {}, ...browser.asNextRequest() } as any,
      res
    );
  });

  return me.status === 200 ? me.body.response : null;
};

const localUser = async (
  email: string,
  data: { emailVerified?: Date | null; password?: string | null } = {}
) =>
  prisma.user.create({
    data: {
      email,
      username: `local_${crypto.randomBytes(5).toString("hex")}`,
      password: bcrypt.hashSync(PASSWORD, 4),
      emailVerified: new Date(),
      ...data,
    },
  });

describe.skipIf(!process.env.DATABASE_URL)("SSO through Better Auth", () => {
  beforeAll(async () => {
    await startProvider();

    vi.stubEnv("NEXTAUTH_SECRET", "sso-integration-test-secret");
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    vi.stubEnv("BETTER_AUTH_URL", "");
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    vi.stubEnv("EMAIL_FROM", "");
    vi.stubEnv("EMAIL_SERVER", "");
    vi.stubEnv("NEXT_PUBLIC_EMAIL_PROVIDER", "");
    vi.stubEnv("DISABLE_NEW_SSO_USERS", "");

    server = await startAuthServer({
      NEXT_PUBLIC_OIDC_ENABLED: "true",
      OIDC_CLIENT_ID: "linkwarden-e2e",
      OIDC_CLIENT_SECRET: "linkwarden-e2e-secret",
      OIDC_WELLKNOWN_URL: `${providerUrl}/.well-known/openid-configuration`,
    });

    prisma = (await import("@linkwarden/prisma")).prisma;
    meRoute = (await import("@/pages/api/v1/users/me")).default;
  });

  afterAll(async () => {
    await server?.close();
    provider?.kill();

    if (prisma) {
      await prisma.user.deleteMany({
        where: {
          OR: [
            { email: { in: createdEmails, mode: "insensitive" } },
            {
              accounts: {
                some: { providerAccountId: { startsWith: "sso-it-" } },
              },
            },
          ],
        },
      });
      await prisma.$disconnect();
    }

    vi.unstubAllEnvs();
  });

  it("signs a new person up like NextAuth did", async () => {
    const email = uniqueEmail("new-person");
    const sub = `sso-it-${crypto.randomUUID()}`;
    const browser = createBrowser(server.origin);

    const result = await ssoSignIn(browser, {
      sub,
      email,
      email_verified: true,
      name: "New Person",
      preferred_username: `newperson${Date.now()}`,
    });

    expect(result).toEqual({ location: "/dashboard", error: null });
    expect(browser.jar.has(SESSION_COOKIE)).toBe(true);

    const user = await prisma.user.findUniqueOrThrow({
      where: { email: email.toLowerCase() },
      include: { accounts: true, dashboardSections: true },
    });
    expect(user.name).toBe("New Person");
    expect(user.username).toMatch(/^newperson\d+$/);
    expect(user.emailVerified).toBeInstanceOf(Date);
    expect(user.password).toBeNull();
    expect(user.accounts).toMatchObject([
      { provider: "oidc", providerAccountId: sub, type: "oauth" },
    ]);
    expect(
      user.dashboardSections.map((section) => section.type).sort()
    ).toEqual(["PINNED_LINKS", "RECENT_LINKS", "STATS"]);

    expect((await signedInUser(browser))?.id).toBe(user.id);
  });

  it("makes up a username when the provider sends none", async () => {
    const email = uniqueEmail("no-username");
    const browser = createBrowser(server.origin);

    await ssoSignIn(browser, {
      sub: `sso-it-${crypto.randomUUID()}`,
      email,
      email_verified: true,
    });

    const user = await prisma.user.findUniqueOrThrow({
      where: { email: email.toLowerCase() },
    });
    expect(user.username).toMatch(/^user\d+$/);
  });

  it("signs an account NextAuth linked into the same user, even when its email changed since", async () => {
    const email = uniqueEmail("linked-before");
    const sub = `sso-it-${crypto.randomUUID()}`;
    const user = await localUser(email, { password: null });
    // A row as NextAuth's Prisma adapter wrote it
    const account = await prisma.account.create({
      data: {
        userId: user.id,
        type: "oauth",
        provider: "oidc",
        providerAccountId: sub,
        access_token: "old",
        scope: "openid email profile",
      },
    });
    // Prisma ignores these columns now
    await prisma.$executeRaw`
      UPDATE "Account"
      SET "expires_at" = 1700000000, "token_type" = 'bearer'
      WHERE "id" = ${account.id}
    `;

    const browser = createBrowser(server.origin);
    const result = await ssoSignIn(browser, {
      sub,
      email: uniqueEmail("renamed-at-idp"),
      email_verified: true,
    });

    expect(result.error).toBeNull();
    expect((await signedInUser(browser))?.id).toBe(user.id);
    expect(await prisma.account.count({ where: { userId: user.id } })).toBe(1);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).email
    ).toBe(email);
  });

  it("links a verified provider email to a password account that has no SSO yet, keeping its password", async () => {
    const email = uniqueEmail("link-verified");
    const user = await localUser(email);
    const sub = `sso-it-${crypto.randomUUID()}`;

    const browser = createBrowser(server.origin);
    const result = await ssoSignIn(browser, {
      sub,
      email,
      email_verified: true,
    });

    expect(result.error).toBeNull();
    expect((await signedInUser(browser))?.id).toBe(user.id);

    const after = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      include: { accounts: true },
    });
    expect(after.accounts).toMatchObject([
      { provider: "oidc", providerAccountId: sub },
    ]);
    expect(after.password).toBe(user.password);
  });

  it("drops the password of an unverified account the provider vouches for, since a stranger may have set it", async () => {
    const email = uniqueEmail("prehijack");
    const user = await localUser(email, { emailVerified: null });

    const browser = createBrowser(server.origin);
    const result = await ssoSignIn(browser, {
      sub: `sso-it-${crypto.randomUUID()}`,
      email,
      email_verified: true,
    });

    expect(result.error).toBeNull();
    expect((await signedInUser(browser))?.id).toBe(user.id);

    const after = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });
    expect(after.password).toBeNull();
    expect(after.emailVerified).toBeInstanceOf(Date);
  });

  it("won't link when the provider doesn't vouch for the email", async () => {
    const email = uniqueEmail("unverified-at-idp");
    const user = await localUser(email);

    const browser = createBrowser(server.origin);
    const result = await ssoSignIn(browser, {
      sub: `sso-it-${crypto.randomUUID()}`,
      email,
      email_verified: false,
    });

    expect(result.location).toBe("/login");
    expect(result.error).toBe("account_not_linked");
    expect(browser.jar.has(SESSION_COOKIE)).toBe(false);
    expect(await prisma.account.count({ where: { userId: user.id } })).toBe(0);
  });

  it("won't add a second SSO login to an account automatically", async () => {
    const email = uniqueEmail("second-sso");
    const user = await localUser(email, { password: null });
    await prisma.account.create({
      data: {
        userId: user.id,
        type: "oauth",
        provider: "github",
        providerAccountId: `sso-it-github-${user.id}`,
      },
    });

    const browser = createBrowser(server.origin);
    const result = await ssoSignIn(browser, {
      sub: `sso-it-${crypto.randomUUID()}`,
      email,
      email_verified: true,
    });

    expect(result.location).toBe("/login");
    expect(result.error).not.toBeNull();
    expect(browser.jar.has(SESSION_COOKIE)).toBe(false);
    expect(
      await prisma.account.findMany({ where: { userId: user.id } })
    ).toMatchObject([{ provider: "github" }]);
    expect(
      await prisma.user.count({
        where: { email: { equals: email, mode: "insensitive" } },
      })
    ).toBe(1);
  });

  it("finds an SSO user NextAuth stored with capitals instead of making a second one", async () => {
    const email = uniqueEmail("Mixed-Case").replace("mixed", "Mixed");
    const user = await localUser(email, { password: null });
    await prisma.account.create({
      data: {
        userId: user.id,
        type: "oauth",
        provider: "github",
        providerAccountId: `sso-it-github-${user.id}`,
      },
    });

    const browser = createBrowser(server.origin);
    const result = await ssoSignIn(browser, {
      sub: `sso-it-${crypto.randomUUID()}`,
      email,
      email_verified: true,
    });

    // Like NextAuth: the account is found and not linked automatically
    expect(result.error).not.toBeNull();
    expect(
      await prisma.user.count({
        where: { email: { equals: email, mode: "insensitive" } },
      })
    ).toBe(1);
  });

  it("signs up and back in someone whose provider sends no email, storing none", async () => {
    const sub = `sso-it-${crypto.randomUUID()}`;
    const browser = createBrowser(server.origin);

    const first = await ssoSignIn(browser, { sub, name: "No Email" });
    expect(first.error).toBeNull();

    const account = await prisma.account.findFirstOrThrow({
      where: { provider: "oidc", providerAccountId: sub },
      include: { user: true },
    });
    expect(account.user.email).toBeNull();
    expect(account.user.name).toBe("No Email");
    expect((await signedInUser(browser))?.id).toBe(account.userId);

    const again = createBrowser(server.origin);
    const second = await ssoSignIn(again, { sub, name: "No Email" });
    expect(second.error).toBeNull();
    expect((await signedInUser(again))?.id).toBe(account.userId);
    expect(
      await prisma.account.count({
        where: { provider: "oidc", providerAccountId: sub },
      })
    ).toBe(1);
  });

  it("lets an existing email-less user NextAuth created sign in", async () => {
    const sub = `sso-it-${crypto.randomUUID()}`;
    const user = await prisma.user.create({
      data: {
        username: `noemail_${crypto.randomBytes(5).toString("hex")}`,
        emailVerified: new Date(),
        accounts: {
          create: { type: "oauth", provider: "oidc", providerAccountId: sub },
        },
      },
    });

    const browser = createBrowser(server.origin);
    const result = await ssoSignIn(browser, { sub });

    expect(result.error).toBeNull();
    expect((await signedInUser(browser))?.id).toBe(user.id);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).email
    ).toBeNull();
  });

  it("refuses an OAuth callback without the state it started with", async () => {
    const browser = createBrowser(server.origin);
    const forged = await browser.request(
      "/api/v1/auth/callback/oidc?code=made-up&state=made-up"
    );

    expect(forged.location).toMatch(/^\/login\?error=/);
    expect(browser.jar.has(SESSION_COOKIE)).toBe(false);
  });
});

describe.skipIf(!process.env.DATABASE_URL)(
  "SSO with DISABLE_NEW_SSO_USERS",
  () => {
    beforeAll(async () => {
      vi.resetModules();
      await startProvider();

      vi.stubEnv("NEXTAUTH_SECRET", "sso-integration-test-secret");
      vi.stubEnv("BETTER_AUTH_SECRET", "");
      vi.stubEnv("BETTER_AUTH_URL", "");
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      vi.stubEnv("EMAIL_FROM", "");
      vi.stubEnv("EMAIL_SERVER", "");

      server = await startAuthServer({
        DISABLE_NEW_SSO_USERS: "true",
        NEXT_PUBLIC_OIDC_ENABLED: "true",
        OIDC_CLIENT_ID: "linkwarden-e2e",
        OIDC_CLIENT_SECRET: "linkwarden-e2e-secret",
        OIDC_WELLKNOWN_URL: `${providerUrl}/.well-known/openid-configuration`,
      });

      prisma = (await import("@linkwarden/prisma")).prisma;
      meRoute = (await import("@/pages/api/v1/users/me")).default;
    });

    afterAll(async () => {
      await server?.close();
      provider?.kill();

      if (prisma) {
        await prisma.user.deleteMany({
          where: {
            OR: [
              { email: { in: createdEmails, mode: "insensitive" } },
              {
                accounts: {
                  some: { providerAccountId: { startsWith: "sso-it-" } },
                },
              },
            ],
          },
        });
        await prisma.$disconnect();
      }

      vi.unstubAllEnvs();
    });

    it("turns away someone new", async () => {
      const email = uniqueEmail("no-new-users");
      const browser = createBrowser(server.origin);

      const result = await ssoSignIn(browser, {
        sub: `sso-it-${crypto.randomUUID()}`,
        email,
        email_verified: true,
      });

      expect(result.location).toBe("/login");
      expect(result.error).toBe("signup_disabled");
      expect(
        await prisma.user.count({ where: { email: email.toLowerCase() } })
      ).toBe(0);
    });

    it("still signs in someone whose account is linked", async () => {
      const email = uniqueEmail("already-linked");
      const sub = `sso-it-${crypto.randomUUID()}`;
      const user = await localUser(email, { password: null });
      await prisma.account.create({
        data: {
          userId: user.id,
          type: "oauth",
          provider: "oidc",
          providerAccountId: sub,
        },
      });

      const browser = createBrowser(server.origin);
      const result = await ssoSignIn(browser, {
        sub,
        email,
        email_verified: true,
      });

      expect(result.error).toBeNull();
      expect((await signedInUser(browser))?.id).toBe(user.id);
    });

    it("doesn't link an SSO login to an existing account, like NextAuth", async () => {
      const email = uniqueEmail("no-linking");
      const user = await localUser(email);

      const browser = createBrowser(server.origin);
      const result = await ssoSignIn(browser, {
        sub: `sso-it-${crypto.randomUUID()}`,
        email,
        email_verified: true,
      });

      expect(result.error).not.toBeNull();
      expect(browser.jar.has(SESSION_COOKIE)).toBe(false);
      expect(await prisma.account.count({ where: { userId: user.id } })).toBe(
        0
      );
    });
  }
);
