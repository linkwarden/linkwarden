import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import crypto from "crypto";
import path from "path";
import {
  SESSION_COOKIE,
  createBrowser,
  startAuthServer,
} from "./authTestServer";

// Better Auth's routes Linkwarden adds or keeps from NextAuth (credentials,
// invitations, /session, /csrf, /signout) and its origin check, through the
// real /api/v1/auth route against a real database (DATABASE_URL).

vi.mock("next-i18next.config", () => ({
  i18n: { locales: ["en"] },
}));

const { sendMail, updateSeats } = vi.hoisted(() => ({
  sendMail: vi.fn(async () => ({ rejected: [], pending: [] })),
  updateSeats: vi.fn(async () => undefined),
}));

vi.mock("@linkwarden/lib/transporter", () => ({ default: { sendMail } }));
vi.mock("@/lib/api/billing/updateSeats", () => ({ default: updateSeats }));

const NEXTAUTH_SECRET = "routes-integration-nextauth-secret";
const BETTER_AUTH_SECRET = "routes-integration-better-auth-secret";
const PASSWORD = "Routes-passw0rd";

let prisma: typeof import("@linkwarden/prisma").prisma;
let server: Awaited<ReturnType<typeof startAuthServer>>;

const createdUserIds: number[] = [];

const unique = (label: string) =>
  `${label}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

const createUser = async (data: Record<string, unknown> = {}) => {
  const name = unique("routes");
  const user = await prisma.user.create({
    data: {
      username: name,
      email: `${name}@routes.test`,
      emailVerified: new Date(),
      password: bcrypt.hashSync(PASSWORD, 4),
      ...data,
    },
  });
  createdUserIds.push(user.id);
  return user;
};

// An admin with a Stripe subscription and an invited member who hasn't accepted yet
const invitedMember = async () => {
  const admin = await createUser();
  const subscription = await prisma.subscription.create({
    data: {
      userId: admin.id,
      active: true,
      provider: "STRIPE",
      stripeSubscriptionId: unique("sub"),
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date(Date.now() + 30 * 86400000),
      quantity: 1,
    },
  });
  const member = await createUser({
    password: null,
    emailVerified: null,
    parentSubscriptionId: subscription.id,
  });

  return { admin, member, subscription };
};

// The link the last invitation email carried
const lastInviteLink = () => {
  const html = (sendMail.mock.calls.at(-1) as any)[0].html as string;
  const href = html.match(
    /https?:\/\/[^\s"<>]+\/callback\/invite\?[^\s"<>]+/
  )?.[0];

  // Handlebars escapes the HTML
  return new URL(
    (href as string).replace(/&#x3D;/g, "=").replace(/&amp;/g, "&")
  );
};

const legacyHash = (token: string, secret: string) =>
  crypto.createHash("sha256").update(`${token}${secret}`).digest("hex");

describe.skipIf(!process.env.DATABASE_URL)("auth routes", () => {
  beforeAll(async () => {
    vi.stubEnv("NEXTAUTH_SECRET", NEXTAUTH_SECRET);
    // Set too, so links and tokens from before it was set have to keep working
    vi.stubEnv("BETTER_AUTH_SECRET", BETTER_AUTH_SECRET);
    vi.stubEnv("BETTER_AUTH_URL", "");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_routes");
    vi.stubEnv("EMAIL_FROM", "linkwarden@routes.test");
    vi.stubEnv("EMAIL_SERVER", "smtp://127.0.0.1:1");
    vi.stubEnv("NEXT_PUBLIC_EMAIL_PROVIDER", "true");
    vi.stubEnv("NEXT_PUBLIC_CREDENTIALS_ENABLED", "true");

    // Email templates are read from the working directory, which is apps/web under Next.js
    vi.spyOn(process, "cwd").mockReturnValue(
      path.resolve(__dirname, "../../..")
    );

    server = await startAuthServer();
    prisma = (await import("@linkwarden/prisma")).prisma;
  });

  afterAll(async () => {
    await server?.close();

    if (prisma) {
      await prisma.subscription.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      await prisma.$disconnect();
    }

    vi.unstubAllEnvs();
  });

  describe("signing in with a password", () => {
    it("answers the messages the login page looks for", async () => {
      const user = await createUser();
      const browser = createBrowser(server.origin);

      const wrong = await browser.request("/api/v1/auth/sign-in/credentials", {
        json: { username: user.username, password: "nope" },
      });
      expect(wrong.status).toBe(401);
      expect(wrong.body.message).toBe("Invalid credentials.");

      const unverified = await createUser({ emailVerified: null });
      const needsCode = await browser.request(
        "/api/v1/auth/sign-in/credentials",
        { json: { username: unverified.email, password: PASSWORD } }
      );
      expect(needsCode.status).toBe(401);
      expect(needsCode.body.message).toBe("Email not verified.");
      expect(browser.jar.has(SESSION_COOKIE)).toBe(false);

      const right = await browser.request("/api/v1/auth/sign-in/credentials", {
        json: { username: user.username!.toUpperCase(), password: PASSWORD },
      });
      expect(right.status).toBe(200);
      expect(right.body).toEqual({ user: { id: user.id } });
      expect(browser.jar.has(SESSION_COOKIE)).toBe(true);
    });

    it("is turned off with NEXT_PUBLIC_CREDENTIALS_ENABLED=false", async () => {
      const user = await createUser();
      vi.stubEnv("NEXT_PUBLIC_CREDENTIALS_ENABLED", "false");

      try {
        const browser = createBrowser(server.origin);
        const result = await browser.request(
          "/api/v1/auth/sign-in/credentials",
          { json: { username: user.username, password: PASSWORD } }
        );
        expect(result.status).toBe(400);
        expect(browser.jar.has(SESSION_COOKIE)).toBe(false);
      } finally {
        vi.stubEnv("NEXT_PUBLIC_CREDENTIALS_ENABLED", "true");
      }
    });

    it("won't sign anyone in from another site", async () => {
      const user = await createUser();
      const browser = createBrowser(server.origin);
      // Any cookie makes Better Auth check where the request came from
      browser.jar.set("theme", "dark");

      const result = await browser.request("/api/v1/auth/sign-in/credentials", {
        json: { username: user.username, password: PASSWORD },
        headers: { origin: "https://evil.example" },
      });

      expect(result.status).toBe(403);
      expect(browser.jar.has(SESSION_COOKIE)).toBe(false);
    });
  });

  describe("NextAuth's routes", () => {
    it("answers /session like NextAuth: an empty object when signed out", async () => {
      const browser = createBrowser(server.origin);

      const signedOut = await browser.request("/api/v1/auth/session");
      expect(signedOut.status).toBe(200);
      expect(signedOut.body).toEqual({});

      const user = await createUser({ name: "Session User" });
      await browser.request("/api/v1/auth/sign-in/credentials", {
        json: { username: user.username, password: PASSWORD },
      });

      const signedIn = await browser.request("/api/v1/auth/session");
      expect(signedIn.body).toEqual({
        user: {
          id: user.id,
          name: "Session User",
          email: user.email,
          image: null,
        },
        expires: expect.any(String),
      });
      expect(new Date(signedIn.body.expires).getTime()).toBeGreaterThan(
        Date.now() + 29 * 86400000
      );
    });

    it("hands out one CSRF token per browser and logs in with it, the way NixOS' test does", async () => {
      const user = await createUser();
      const script = createBrowser(server.origin);

      const first = (await script.request("/api/v1/auth/csrf")).body.csrfToken;
      const second = (await script.request("/api/v1/auth/csrf")).body.csrfToken;
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(second).toBe(first);

      const login = await script.request("/api/v1/auth/callback/credentials", {
        form: {
          username: user.username!,
          password: PASSWORD,
          csrfToken: first,
        },
        headers: { origin: "" },
      });
      expect(login.status).toBe(302);
      expect(login.location).toBe(`${server.origin}/`);
      expect(script.jar.has(SESSION_COOKIE)).toBe(true);

      expect((await script.request("/api/v1/auth/session")).body.user.id).toBe(
        user.id
      );
    });

    it("sends a failed form login to the error page with NextAuth's message", async () => {
      const user = await createUser();
      const script = createBrowser(server.origin);
      const { csrfToken } = (await script.request("/api/v1/auth/csrf")).body;

      const login = await script.request("/api/v1/auth/callback/credentials", {
        form: { username: user.username!, password: "wrong", csrfToken },
        headers: { origin: "" },
      });

      expect(login.status).toBe(302);
      expect(new URL(login.location as string).searchParams.get("error")).toBe(
        "Invalid credentials."
      );
      expect(script.jar.has(SESSION_COOKIE)).toBe(false);
    });

    it("only goes back to a callbackUrl on this instance", async () => {
      const user = await createUser();

      for (const [callbackUrl, expected] of [
        ["/collections", `${server.origin}/collections`],
        [`${server.origin}/links?x=1`, `${server.origin}/links?x=1`],
        ["https://evil.example/phish", `${server.origin}/`],
        ["//evil.example/phish", `${server.origin}/`],
      ]) {
        const script = createBrowser(server.origin);
        const { csrfToken } = (await script.request("/api/v1/auth/csrf")).body;
        const login = await script.request(
          "/api/v1/auth/callback/credentials",
          {
            form: {
              username: user.username!,
              password: PASSWORD,
              csrfToken,
              callbackUrl,
              json: "true",
            },
            headers: { origin: "" },
          }
        );

        expect(login.body.url, callbackUrl).toBe(expected);
      }
    });

    it("won't log in with a CSRF token that isn't this browser's", async () => {
      const user = await createUser();
      const attacker = createBrowser(server.origin);
      const { csrfToken } = (await attacker.request("/api/v1/auth/csrf")).body;

      const victim = createBrowser(server.origin);
      const login = await victim.request("/api/v1/auth/callback/credentials", {
        form: { username: user.username!, password: PASSWORD, csrfToken },
        headers: { origin: "https://evil.example" },
      });

      expect(login.status).toBe(302);
      expect(login.location).toMatch(/csrf=true/);
      expect(victim.jar.has(SESSION_COOKIE)).toBe(false);
    });

    it("signs out with /signout and a CSRF token", async () => {
      const user = await createUser();
      const script = createBrowser(server.origin);
      const { csrfToken } = (await script.request("/api/v1/auth/csrf")).body;
      await script.request("/api/v1/auth/callback/credentials", {
        form: { username: user.username!, password: PASSWORD, csrfToken },
        headers: { origin: "" },
      });
      const copy = script.cookieHeader();

      const withoutToken = await script.request("/api/v1/auth/signout", {
        form: { json: "true" },
        headers: { origin: "" },
      });
      expect(withoutToken.status).toBe(403);
      expect(script.jar.has(SESSION_COOKIE)).toBe(true);

      const signedOut = await script.request("/api/v1/auth/signout", {
        form: { csrfToken, json: "true" },
        headers: { origin: "" },
      });
      expect(signedOut.body).toEqual({ url: `${server.origin}/` });
      expect(script.jar.has(SESSION_COOKIE)).toBe(false);

      const replayed = createBrowser(server.origin);
      const session = await replayed.request("/api/v1/auth/session", {
        headers: { cookie: copy },
      });
      expect(session.body).toEqual({});
    });
  });

  describe("invitations", () => {
    it("emails the member a link that verifies them, signs them in and adds a seat", async () => {
      const { member, subscription } = await invitedMember();
      sendMail.mockClear();
      updateSeats.mockClear();

      const admin = createBrowser(server.origin);
      const sent = await admin.request("/api/v1/auth/invite/send", {
        json: { email: member.email, callbackURL: "/member-onboarding" },
      });
      expect(sent.status).toBe(200);
      expect(sendMail).toHaveBeenCalledTimes(1);

      // Like NextAuth, an invited member gets an "invite" account
      expect(
        await prisma.account.findMany({ where: { userId: member.id } })
      ).toMatchObject([
        { provider: "invite", type: "email", providerAccountId: member.email },
      ]);

      const link = lastInviteLink();
      expect(link.pathname).toBe("/api/v1/auth/callback/invite");

      const invitee = createBrowser(server.origin);
      const accepted = await invitee.request(link.pathname + link.search);
      expect(accepted.status).toBe(302);
      expect(invitee.jar.has(SESSION_COOKIE)).toBe(true);
      expect((await invitee.request("/api/v1/auth/session")).body.user.id).toBe(
        member.id
      );

      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: member.id } }))
          .emailVerified
      ).toBeInstanceOf(Date);
      // The admin and the member are over the one seat
      expect(updateSeats).toHaveBeenCalledWith(
        subscription.stripeSubscriptionId,
        2
      );

      // A link only works once
      const reused = await createBrowser(server.origin).request(
        link.pathname + link.search
      );
      expect(reused.location).toBe("/login?error=Verification");
    });

    it("accepts a link NextAuth sent before the switch, hashed with NEXTAUTH_SECRET", async () => {
      const { member } = await invitedMember();
      const token = crypto.randomBytes(32).toString("hex");
      await prisma.verificationToken.create({
        data: {
          identifier: member.email!,
          token: legacyHash(token, NEXTAUTH_SECRET),
          expires: new Date(Date.now() + 10 * 60 * 1000),
        },
      });

      const invitee = createBrowser(server.origin);
      const accepted = await invitee.request(
        `/api/v1/auth/callback/invite?token=${token}&email=${encodeURIComponent(
          member.email!
        )}`
      );

      expect(accepted.location).toBe("/");
      expect(invitee.jar.has(SESSION_COOKIE)).toBe(true);
    });

    it("turns down expired and made-up links", async () => {
      const { member } = await invitedMember();
      const token = crypto.randomBytes(32).toString("hex");
      await prisma.verificationToken.create({
        data: {
          identifier: member.email!,
          token: legacyHash(token, BETTER_AUTH_SECRET),
          expires: new Date(Date.now() - 1000),
        },
      });

      for (const query of [
        `token=${token}&email=${encodeURIComponent(member.email!)}`,
        `token=made-up&email=${encodeURIComponent(member.email!)}`,
        "",
      ]) {
        const invitee = createBrowser(server.origin);
        const result = await invitee.request(
          `/api/v1/auth/callback/invite?${query}`
        );

        expect(result.location).toBe("/login?error=Verification");
        expect(invitee.jar.has(SESSION_COOKIE)).toBe(false);
      }
    });

    it("never logs into an unverified account that has a password", async () => {
      const { subscription } = await invitedMember();
      const victim = await createUser({
        emailVerified: null,
        parentSubscriptionId: subscription.id,
      });
      const token = crypto.randomBytes(32).toString("hex");
      await prisma.verificationToken.create({
        data: {
          identifier: victim.email!,
          token: legacyHash(token, BETTER_AUTH_SECRET),
          expires: new Date(Date.now() + 10 * 60 * 1000),
        },
      });

      const attacker = createBrowser(server.origin);
      const result = await attacker.request(
        `/api/v1/auth/callback/invite?token=${token}&email=${encodeURIComponent(
          victim.email!
        )}`
      );

      expect(result.location).toBe("/login?error=AccessDenied");
      expect(attacker.jar.has(SESSION_COOKIE)).toBe(false);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: victim.id } }))
          .emailVerified
      ).toBeNull();
    });

    it("only sends invitations to members who haven't accepted, four per five minutes", async () => {
      const outsider = await createUser({ emailVerified: null });
      const admin = createBrowser(server.origin);

      const notAMember = await admin.request("/api/v1/auth/invite/send", {
        json: { email: outsider.email },
      });
      expect(notAMember.status).toBe(400);
      expect(notAMember.body.message).toBe("Invalid email.");

      const { member } = await invitedMember();
      sendMail.mockClear();

      for (let i = 0; i < 4; i++)
        expect(
          (
            await admin.request("/api/v1/auth/invite/send", {
              json: { email: member.email },
            })
          ).status
        ).toBe(200);

      const fifth = await admin.request("/api/v1/auth/invite/send", {
        json: { email: member.email },
      });
      expect(fifth.status).toBe(429);
      expect(sendMail).toHaveBeenCalledTimes(4);
    });
  });

  describe("Better Auth's own routes Linkwarden doesn't use", () => {
    it("are turned off", async () => {
      const user = await createUser();
      const browser = createBrowser(server.origin);
      await browser.request("/api/v1/auth/sign-in/credentials", {
        json: { username: user.username, password: PASSWORD },
      });

      for (const [path, json] of [
        ["/update-user", { name: "Changed", image: "https://evil.example/x" }],
        ["/change-password", { currentPassword: PASSWORD, newPassword: "x" }],
        [
          "/sign-up/email",
          { email: "x@routes.test", password: "x", name: "x" },
        ],
        ["/sign-in/email", { email: user.email, password: PASSWORD }],
        ["/delete-user", {}],
        ["/link-social", { provider: "oidc" }],
        ["/unlink-account", { providerId: "oidc" }],
        ["/request-password-reset", { email: user.email }],
        // Linkwarden's own, which only its routes call
        ["/rotate-session", {}],
      ] as const) {
        const result = await browser.request(`/api/v1/auth${path}`, { json });
        expect(result.status, path).toBe(404);
      }

      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).name
      ).toBe(user.name);
    });
  });
});
