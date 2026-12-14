import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import crypto from "crypto";
import {
  SESSION_COOKIE,
  createBrowser,
  startAuthServer,
} from "./authTestServer";

// Better Auth's rate limits as a production server sets them up, through the
// real /api/v1/auth route against a real database (DATABASE_URL). The limit
// on the password checks outside Better Auth is in passwordCheckRoutes.

vi.mock("next-i18next.config", () => ({
  i18n: { locales: ["en"] },
}));

const PASSWORD = "Rate-limit-passw0rd";

let prisma: typeof import("@linkwarden/prisma").prisma;
let server: Awaited<ReturnType<typeof startAuthServer>>;

const createdUserIds: number[] = [];

const createUser = async () => {
  const username = `rate-limit-${Date.now()}-${crypto
    .randomBytes(3)
    .toString("hex")}`;
  const user = await prisma.user.create({
    data: {
      username,
      email: `${username}@lab.test`,
      emailVerified: new Date(),
      password: bcrypt.hashSync(PASSWORD, 4),
    },
  });
  createdUserIds.push(user.id);
  return user;
};

let nextAddress = 1;

// A client address of its own, as a reverse proxy would pass it on
const fromNewAddress = () => ({
  "x-forwarded-for": `198.51.100.${nextAddress++}`,
});

const hasSessionCookie = (setCookies: string[]) =>
  setCookies.some(
    (header) =>
      header.startsWith(`${SESSION_COOKIE}=`) && !/max-age=0/i.test(header)
  );

const webLogin = (
  username: string,
  password: string,
  headers: Record<string, string>
) =>
  createBrowser(server.origin).request("/api/v1/auth/sign-in/credentials", {
    json: { username, password },
    headers,
  });

// What scripts that logged in through NextAuth send
const nextAuthLogin = async (
  username: string,
  password: string,
  headers: Record<string, string>
) => {
  const browser = createBrowser(server.origin);
  const { csrfToken } = (
    await browser.request("/api/v1/auth/csrf", { headers })
  ).body;

  return browser.request("/api/v1/auth/callback/credentials", {
    form: { username, password, csrfToken, callbackUrl: "/", json: "true" },
    headers: { ...headers, origin: "" },
  });
};

describe.skipIf(!process.env.DATABASE_URL)(
  "auth rate limits in production",
  () => {
    beforeAll(async () => {
      // Read when the auth module loads
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("DISABLE_AUTH_RATE_LIMIT", "");
      vi.stubEnv("NEXTAUTH_SECRET", "rate-limit-secret");
      vi.stubEnv("BETTER_AUTH_SECRET", "");
      vi.stubEnv("BETTER_AUTH_URL", "");
      vi.stubEnv("NEXT_PUBLIC_CREDENTIALS_ENABLED", "true");
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      vi.stubEnv("EMAIL_FROM", "");
      vi.stubEnv("EMAIL_SERVER", "");

      server = await startAuthServer();
      prisma = (await import("@linkwarden/prisma")).prisma;
    });

    afterAll(async () => {
      await server?.close();

      if (prisma) {
        await prisma.user.deleteMany({
          where: { id: { in: createdUserIds } },
        });
        await prisma.$disconnect();
      }

      vi.unstubAllEnvs();
    });

    it("the web login takes 3 attempts in 10 seconds from one address, then answers 429 even for the right password", async () => {
      const user = await createUser();
      const address = fromNewAddress();

      for (let i = 0; i < 3; i++) {
        const wrong = await webLogin(user.username!, `wrong-${i}`, address);
        expect(wrong.status).toBe(401);
        expect(wrong.body.message).toBe("Invalid credentials.");
      }

      const limited = await webLogin(user.username!, PASSWORD, address);
      expect(limited.status).toBe(429);
      // What the login page shows
      expect(limited.body.message).toBe(
        "Too many requests. Please try again later."
      );
      expect(Number(limited.headers.get("x-retry-after"))).toBeGreaterThan(0);
      expect(hasSessionCookie(limited.setCookies)).toBe(false);

      const elsewhere = await webLogin(
        user.username!,
        PASSWORD,
        fromNewAddress()
      );
      expect(elsewhere.status).toBe(200);
      expect(hasSessionCookie(elsewhere.setCookies)).toBe(true);
    });

    it("limits NextAuth's old login route the same way", async () => {
      const user = await createUser();
      const address = fromNewAddress();

      for (let i = 0; i < 3; i++)
        expect(
          (await nextAuthLogin(user.username!, `wrong-${i}`, address)).status
        ).toBe(401);

      const limited = await nextAuthLogin(user.username!, PASSWORD, address);
      expect(limited.status).toBe(429);
      expect(hasSessionCookie(limited.setCookies)).toBe(false);
    });

    it("never limits the session check, which every page load makes", async () => {
      const address = fromNewAddress();
      const browser = createBrowser(server.origin);

      for (let i = 0; i < 110; i++) {
        expect(
          (
            await browser.request("/api/v1/auth/get-session", {
              headers: address,
            })
          ).status
        ).toBe(200);
        expect(
          (await browser.request("/api/v1/auth/session", { headers: address }))
            .status
        ).toBe(200);
      }
    });

    it("lets every other route take 100 requests in 10 seconds from one address", async () => {
      const address = fromNewAddress();
      const browser = createBrowser(server.origin);

      for (let i = 0; i < 100; i++)
        expect(
          (await browser.request("/api/v1/auth/csrf", { headers: address }))
            .status
        ).toBe(200);

      expect(
        (await browser.request("/api/v1/auth/csrf", { headers: address }))
          .status
      ).toBe(429);
      expect(
        (
          await browser.request("/api/v1/auth/csrf", {
            headers: fromNewAddress(),
          })
        ).status
      ).toBe(200);
    });
  }
);
