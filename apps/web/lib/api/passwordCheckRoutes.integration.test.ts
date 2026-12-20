import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import bcrypt from "bcrypt";
import {
  SESSION_COOKIE,
  createBrowser,
  startAuthServer,
} from "./auth/authTestServer";

// Password checks through the real API routes (the session API, the web
// login and NextAuth's old login route, the settings prompts and deleting the
// account), and the limit on them outside Better Auth's own routes (see
// auth/passwordAttemptLimit), against a real database (DATABASE_URL).

vi.mock("next-i18next.config", () => ({
  i18n: { locales: ["en"] },
}));

vi.mock("@linkwarden/filesystem", () => ({
  createFile: vi.fn(),
  createFolder: vi.fn(),
  removeFile: vi.fn(),
  removeFolder: vi.fn(),
}));

vi.mock("@linkwarden/lib/meilisearchClient", () => ({
  meiliClient: null,
}));

vi.mock("@linkwarden/lib/transporter", () => ({
  default: { sendMail: vi.fn() },
}));

vi.mock("@/lib/api/sendChangeEmailVerificationRequest", () => ({
  default: vi.fn(),
}));

const SECRET = "password-retry-routes-secret";
const PASSWORD = "Corr3ct-horse";
const NEW_PASSWORD = "N3w-battery-staple";

const waitMessage = /^Too many attempts\. Please try again in \d+ seconds?\.$/;

let prisma: typeof import("@linkwarden/prisma").prisma;
let sessionRoute: typeof import("@/pages/api/v1/session").default;
let userRoute: typeof import("@/pages/api/v1/users/[id]").default;
let meRoute: typeof import("@/pages/api/v1/users/me").default;
let server: Awaited<ReturnType<typeof startAuthServer>>;
let createSession: typeof import("./controllers/session/createSession").default;
let sendChangeEmailVerificationRequest: typeof import("@/lib/api/sendChangeEmailVerificationRequest").default;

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
  return { ...state, headers, setCookies };
};

const hasSessionCookie = (setCookies: string[]) =>
  setCookies.some(
    (header) =>
      header.startsWith(`${SESSION_COOKIE}=`) && !/max-age=0/i.test(header)
  );

const uniqueName = (label: string) =>
  `${label}-${Date.now().toString(36)}${Math.random()
    .toString(36)
    .slice(2, 7)}`;

const createUser = async (
  label: string,
  { withPassword = true, emailVerified = true } = {}
) => {
  const username = uniqueName(label);
  const user = await prisma.user.create({
    data: {
      username,
      email: `${username}@lab.test`,
      emailVerified: emailVerified ? new Date() : undefined,
      name: label,
      password: withPassword ? bcrypt.hashSync(PASSWORD, 4) : undefined,
    },
  });
  createdUserIds.push(user.id);
  return user;
};

const apiLogin = (
  username: string,
  password: string,
  headers: Record<string, string> = {}
) =>
  call(sessionRoute, {
    method: "POST",
    headers,
    body: { username, password },
  });

// What the login page sends
const webLogin = async (username: string, password?: string) => {
  const result = await createBrowser(server.origin).request(
    "/api/v1/auth/sign-in/credentials",
    { json: { username, password } }
  );

  return {
    ...result,
    // The message the login page shows, null when it signed in
    error: result.status === 200 ? null : result.body?.message ?? null,
  };
};

// What scripts that logged in through NextAuth send: /csrf first, then the
// credentials form with its token
const nextAuthLogin = async (username: string, password?: string) => {
  const browser = createBrowser(server.origin);
  const { csrfToken } = (await browser.request("/api/v1/auth/csrf")).body;
  const result = await browser.request("/api/v1/auth/callback/credentials", {
    form: { username, password, csrfToken, callbackUrl: "/", json: "true" },
    headers: { origin: "" },
  });

  return {
    ...result,
    error: new URL(result.body.url).searchParams.get("error"),
  };
};

const webLoginError = (result: { error: string | null }) => result.error;

const failApiLogins = async (
  username: string,
  count: number,
  headers: Record<string, string> = {}
) => {
  for (let i = 0; i < count; i++)
    expect(
      (await apiLogin(username, `wrong-password-${i}`, headers)).status
    ).toBe(400);
};

let nextAddress = 1;

// A client address of its own, as a reverse proxy would pass it on
const fromNewAddress = () => ({
  "x-forwarded-for": `198.51.100.${nextAddress++}`,
});

const bearer = async (userId: number) => ({
  authorization: `Bearer ${
    ((await createSession(userId, "Tests")).response as { token: string }).token
  }`,
});

const putUser = async (
  user: { id: number; username: string | null; email: string | null },
  changes: Record<string, unknown>,
  headers: Record<string, string> = {}
) =>
  call(userRoute, {
    method: "PUT",
    query: { id: String(user.id) },
    headers: { ...(await bearer(user.id)), ...headers },
    body: { username: user.username, email: user.email, ...changes },
  });

const deleteUser = async (
  user: { id: number },
  password?: string,
  headers: Record<string, string> = {}
) =>
  call(userRoute, {
    method: "DELETE",
    query: { id: String(user.id) },
    headers: { ...(await bearer(user.id)), ...headers },
    body: { password },
  });

describe.skipIf(!process.env.DATABASE_URL)(
  "password checks through the API routes",
  () => {
    beforeAll(async () => {
      // Read when the routes load
      vi.stubEnv("NEXTAUTH_SECRET", SECRET);
      vi.stubEnv("NEXTAUTH_URL", "http://127.0.0.1:3000/api/v1/auth");
      vi.stubEnv("NEXT_PUBLIC_CREDENTIALS_ENABLED", "true");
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
      sendChangeEmailVerificationRequest = (
        await import("@/lib/api/sendChangeEmailVerificationRequest")
      ).default;
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.mocked(sendChangeEmailVerificationRequest).mockClear();
    });

    afterAll(async () => {
      await server?.close();

      if (!prisma) return;

      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      await prisma.$disconnect();
      vi.unstubAllEnvs();
    });

    // Tests run outside production, where the limit is off unless a test turns it on
    describe("with no limit per account", () => {
      it("the session API signs in on the right password after 14 wrong ones, twice in a row", async () => {
        const user = await createUser("api-typos");

        for (let round = 0; round < 2; round++) {
          await failApiLogins(user.username!, 14);

          const right = await apiLogin(user.username!, PASSWORD);
          expect(right.status).toBe(200);
          expect(typeof right.body.response.token).toBe("string");
        }
      });

      it("the session API gives the same answer for a wrong password and an unknown username", async () => {
        const user = await createUser("api-same-answer");

        const wrong = await apiLogin(user.username!, "wrong-password");
        const unknown = await apiLogin(uniqueName("nobody"), "wrong-password");

        expect(wrong.status).toBe(400);
        expect(unknown).toMatchObject({ status: 400, body: wrong.body });
      });

      it("the web login signs in on the right password after 14 wrong ones", async () => {
        const user = await createUser("web-typos");

        for (let i = 0; i < 14; i++) {
          const wrong = await webLogin(user.username!, `wrong-password-${i}`);
          expect(webLoginError(wrong)).toBe("Invalid credentials.");
          expect(hasSessionCookie(wrong.setCookies)).toBe(false);
        }

        const right = await webLogin(user.username!, PASSWORD);
        expect(webLoginError(right)).toBeNull();
        expect(hasSessionCookie(right.setCookies)).toBe(true);
      });

      it("the web login refuses a request without a password field like a wrong password", async () => {
        const user = await createUser("web-no-password");

        // Doesn't reach bcrypt, which throws for a missing password
        const result = await webLogin(user.username!);
        expect(webLoginError(result)).toBe("Invalid credentials.");
        expect(hasSessionCookie(result.setCookies)).toBe(false);
      });

      it("an account the old limit held back signs in right away", async () => {
        const user = await createUser("old-limit");
        // What 40 wrong passwords left in the columns Linkwarden 2.17 added (Prisma ignores them now)
        await prisma.$executeRaw`
          UPDATE "User"
          SET "passwordRetries" = 40,
              "passwordRetryAt" = ${new Date().toISOString()}::timestamp(3)
          WHERE "id" = ${user.id}
        `;

        expect((await apiLogin(user.username!, PASSWORD)).status).toBe(200);
        expect(webLoginError(await webLogin(user.username!, PASSWORD))).toBe(
          null
        );
      });

      it("15 logins at once with the right password all go through", async () => {
        const user = await createUser("parallel-right");

        const results = await Promise.all(
          Array.from({ length: 15 }, () => apiLogin(user.username!, PASSWORD))
        );

        expect(results.map((result) => result.status)).toEqual(
          Array(15).fill(200)
        );
      });

      it("changing the password checks the old one", async () => {
        const user = await createUser("change-typos");

        const wrong = await putUser(user, {
          oldPassword: "wrong-password",
          newPassword: NEW_PASSWORD,
        });
        expect(wrong).toMatchObject({
          status: 400,
          body: { response: "Old password is incorrect." },
        });

        const right = await putUser(user, {
          oldPassword: PASSWORD,
          newPassword: NEW_PASSWORD,
        });
        expect(right.status).toBe(200);
        expect((await apiLogin(user.username!, NEW_PASSWORD)).status).toBe(200);
      });

      it("changing the email checks the password and sends the confirmation", async () => {
        const user = await createUser("email-typos");
        const newEmail = `new-${user.email}`;

        const wrong = await putUser(user, {
          email: newEmail,
          password: "wrong-password",
        });
        expect(wrong).toMatchObject({
          status: 400,
          body: { response: "Password is incorrect." },
        });
        expect(sendChangeEmailVerificationRequest).not.toHaveBeenCalled();

        const right = await putUser(user, {
          email: newEmail,
          password: PASSWORD,
        });
        expect(right.status).toBe(200);
        expect(sendChangeEmailVerificationRequest).toHaveBeenCalledWith(
          user.email,
          newEmail,
          user.name
        );
      });

      it("deleting the account works on the right password after a few wrong ones", async () => {
        const user = await createUser("delete-typos");

        for (let i = 0; i < 3; i++)
          expect(await deleteUser(user, `wrong-password-${i}`)).toMatchObject({
            status: 401,
            body: { response: "Invalid credentials." },
          });

        expect((await deleteUser(user, PASSWORD)).status).toBe(200);
        expect(
          await prisma.user.findUnique({ where: { id: user.id } })
        ).toBeNull();
      });

      it("an invited team member can still set their first password", async () => {
        const owner = await createUser("team-owner");
        const subscription = await prisma.subscription.create({
          data: {
            active: true,
            provider: "STRIPE",
            stripeSubscriptionId: uniqueName("sub"),
            currentPeriodStart: new Date(),
            currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3600 * 1000),
            quantity: 2,
            userId: owner.id,
          },
        });
        const username = uniqueName("invited");
        const invited = await prisma.user.create({
          data: {
            username,
            email: `${username}@lab.test`,
            emailVerified: new Date(),
            parentSubscriptionId: subscription.id,
          },
        });
        createdUserIds.push(invited.id);

        const set = await putUser(invited, {
          name: "Invited",
          password: NEW_PASSWORD,
        });

        expect(set.status).toBe(200);
        expect(set.body.response.hasPassword).toBe(true);
        expect((await apiLogin(username, NEW_PASSWORD)).status).toBe(200);
      });
    });

    describe("with the limit on", () => {
      beforeEach(() => {
        // The limit is on in production
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("DISABLE_AUTH_RATE_LIMIT", "");
      });

      afterEach(() => {
        vi.stubEnv("NODE_ENV", "test");
      });

      it("the session API checks 3 attempts in 10 seconds from one address, then answers 429 with Retry-After without checking the password", async () => {
        const user = await createUser("api-limited");
        const address = fromNewAddress();
        await failApiLogins(user.username!, 3, address);

        const result = await apiLogin(user.username!, PASSWORD, address);

        expect(result.status).toBe(429);
        expect(Number(result.headers["retry-after"])).toBeGreaterThanOrEqual(1);
        expect(Number(result.headers["retry-after"])).toBeLessThanOrEqual(10);
        expect(result.body).toEqual({
          response: expect.stringMatching(waitMessage),
          code: "TOO_MANY_ATTEMPTS",
        });
        expect(
          await prisma.accessToken.count({ where: { userId: user.id } })
        ).toBe(0);
      });

      it("counts each address on its own, whichever account it tries", async () => {
        const user = await createUser("api-per-address");
        const other = await createUser("api-per-address-other");
        const address = fromNewAddress();
        await failApiLogins(other.username!, 3, address);

        // The address is held back for every account
        expect((await apiLogin(user.username!, PASSWORD, address)).status).toBe(
          429
        );

        // Another one isn't
        expect(
          (await apiLogin(user.username!, PASSWORD, fromNewAddress())).status
        ).toBe(200);
      });

      it("puts clients whose address it can't tell apart in one count", async () => {
        const user = await createUser("api-no-address");

        // A list of proxies could start with anything
        await failApiLogins(user.username!, 3, {
          "x-forwarded-for": "203.0.113.10, 198.51.100.250",
        });

        expect(
          (
            await apiLogin(user.username!, PASSWORD, {
              "x-forwarded-for": "203.0.113.11, 198.51.100.251",
            })
          ).status
        ).toBe(429);
        expect((await apiLogin(user.username!, PASSWORD)).status).toBe(429);
      });

      it("the session API turns away passwords too short to be valid without counting them", async () => {
        const user = await createUser("api-short");
        const address = fromNewAddress();

        for (let i = 0; i < 5; i++) {
          const short = await apiLogin(user.username!, `short${i}`, address);
          expect(short.status).toBe(400);
          expect(short.body.response).toMatch(/^Error: .* \[password\]$/);
        }

        expect((await apiLogin(user.username!, PASSWORD, address)).status).toBe(
          200
        );
      });

      it("changing the password answers 429 after 3 attempts and saves nothing else from the request", async () => {
        const user = await createUser("change-limited");
        const address = fromNewAddress();
        const sessionBefore = await bearer(user.id);

        for (let i = 0; i < 3; i++)
          expect(
            await putUser(
              user,
              { oldPassword: `wrong-password-${i}`, newPassword: NEW_PASSWORD },
              address
            )
          ).toMatchObject({
            status: 400,
            body: { response: "Old password is incorrect." },
          });

        const result = await call(userRoute, {
          method: "PUT",
          query: { id: String(user.id) },
          headers: { ...sessionBefore, ...address },
          body: {
            username: user.username,
            email: user.email,
            name: "Renamed",
            oldPassword: PASSWORD,
            newPassword: NEW_PASSWORD,
          },
        });

        expect(result.status).toBe(429);
        expect(result.body.response).toMatch(waitMessage);
        expect(Number(result.headers["retry-after"])).toBeGreaterThanOrEqual(1);

        const after = await prisma.user.findUniqueOrThrow({
          where: { id: user.id },
        });
        expect(after.name).toBe(user.name);
        expect(after.sessionVersion).toBe(user.sessionVersion);
        expect(bcrypt.compareSync(PASSWORD, after.password!)).toBe(true);

        // The session that sent it still works
        expect((await call(meRoute, { headers: sessionBefore })).status).toBe(
          200
        );
      });

      it("changing the email answers 429 and sends no confirmation", async () => {
        const user = await createUser("email-limited");
        const address = fromNewAddress();
        const newEmail = `new-${user.email}`;

        for (let i = 0; i < 3; i++)
          expect(
            (
              await putUser(
                user,
                { email: newEmail, password: `wrong-password-${i}` },
                address
              )
            ).status
          ).toBe(400);

        const result = await putUser(
          user,
          { email: newEmail, password: PASSWORD },
          address
        );

        expect(result.status).toBe(429);
        expect(result.body.response).toMatch(waitMessage);
        expect(sendChangeEmailVerificationRequest).not.toHaveBeenCalled();
        expect(
          (await prisma.user.findUniqueOrThrow({ where: { id: user.id } }))
            .email
        ).toBe(user.email);
      });

      it("deleting the account answers 429 and keeps the account and its collections", async () => {
        const user = await createUser("delete-limited");
        const address = fromNewAddress();
        const collection = await prisma.collection.create({
          data: { name: "Keep me", ownerId: user.id, createdById: user.id },
        });

        for (let i = 0; i < 3; i++)
          expect(
            (await deleteUser(user, `wrong-password-${i}`, address)).status
          ).toBe(401);

        const result = await deleteUser(user, PASSWORD, address);

        expect(result.status).toBe(429);
        expect(result.body.response).toMatch(waitMessage);
        expect(
          await prisma.user.findUnique({ where: { id: user.id } })
        ).not.toBeNull();
        expect(
          await prisma.collection.findUnique({ where: { id: collection.id } })
        ).not.toBeNull();
      });

      it("doesn't count saves that don't ask for a password", async () => {
        const user = await createUser("save-unlimited");
        const address = fromNewAddress();

        for (let i = 0; i < 5; i++)
          expect(
            (await putUser(user, { name: `Name ${i}` }, address)).status
          ).toBe(200);

        expect(
          (
            await putUser(
              user,
              { oldPassword: PASSWORD, newPassword: NEW_PASSWORD },
              address
            )
          ).status
        ).toBe(200);
      });

      it("counts the session API and the settings prompts apart", async () => {
        const user = await createUser("separate-counts");
        const address = fromNewAddress();
        await failApiLogins(user.username!, 3, address);

        expect(
          (
            await putUser(
              user,
              { oldPassword: PASSWORD, newPassword: NEW_PASSWORD },
              address
            )
          ).status
        ).toBe(200);
      });

      it("is off with DISABLE_AUTH_RATE_LIMIT=true", async () => {
        vi.stubEnv("DISABLE_AUTH_RATE_LIMIT", "true");
        const user = await createUser("limit-off");
        const address = fromNewAddress();
        await failApiLogins(user.username!, 5, address);

        expect((await apiLogin(user.username!, PASSWORD, address)).status).toBe(
          200
        );
        for (let i = 0; i < 4; i++)
          expect(
            (await deleteUser(user, `wrong-password-${i}`, address)).status
          ).toBe(401);
      });
    });

    describe("through NextAuth's old login route", () => {
      it("answers like NextAuth: the error in the URL, a session cookie only for the right password", async () => {
        const user = await createUser("nextauth-route");

        const wrong = await nextAuthLogin(user.username!, "wrong-password");
        expect(wrong.status).toBe(401);
        expect(webLoginError(wrong)).toBe("Invalid credentials.");
        expect(hasSessionCookie(wrong.setCookies)).toBe(false);

        const right = await nextAuthLogin(user.username!, PASSWORD);
        expect(right.status).toBe(200);
        expect(webLoginError(right)).toBeNull();
        expect(hasSessionCookie(right.setCookies)).toBe(true);
      });

      it("refuses a login without the CSRF token from /csrf", async () => {
        const user = await createUser("nextauth-route-csrf");
        const browser = createBrowser(server.origin);

        const result = await browser.request(
          "/api/v1/auth/callback/credentials",
          {
            form: {
              username: user.username!,
              password: PASSWORD,
              csrfToken: "made-up",
              json: "true",
            },
            headers: { origin: "" },
          }
        );

        expect(new URL(result.body.url).searchParams.get("csrf")).toBe("true");
        expect(hasSessionCookie(result.setCookies)).toBe(false);
      });
    });
  }
);
