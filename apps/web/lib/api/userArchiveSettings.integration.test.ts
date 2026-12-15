import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Changing archive settings through the real user route, signed in with an
// API key, against a real database (DATABASE_URL).

vi.mock("next-i18next.config", () => ({
  i18n: { locales: ["en"] },
}));

let prisma: typeof import("@linkwarden/prisma").prisma;
let userRoute: typeof import("@/pages/api/v1/users/[id]").default;
let publicUserRoute: typeof import("@/pages/api/v1/public/users/[id]").default;
let postToken: typeof import("./controllers/tokens/postToken").default;

const createdUserIds: number[] = [];

const call = async (
  request: {
    method?: string;
    id: number | string;
    key?: string;
    body?: unknown;
  } = { id: 0 },
  route: (req: any, res: any) => unknown = userRoute
) => {
  const state = { status: 200, body: undefined as any };
  const res: any = {
    status(code: number) {
      state.status = code;
      return res;
    },
    setHeader: () => res,
    getHeader: () => undefined,
    json(body: any) {
      state.body = body;
      return res;
    },
    end: () => res,
  };

  await route(
    {
      method: request.method ?? "GET",
      query: { id: String(request.id) },
      headers: request.key ? { authorization: `Bearer ${request.key}` } : {},
      cookies: {},
      body: request.body,
    } as any,
    res
  );

  return state;
};

const createUser = async () => {
  const suffix = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const user = await prisma.user.create({
    data: {
      username: `archive_settings_${suffix}`,
      email: `archive_settings_${suffix}@example.com`,
      emailVerified: new Date(),
    },
  });
  createdUserIds.push(user.id);

  const key = (
    (
      await postToken(
        { name: `key_${Math.random().toString(16).slice(2)}`, expires: 4 },
        user.id
      )
    ).response as { secretKey: string }
  ).secretKey;

  return { user, key };
};

const archiveSettingsOf = (id: number) =>
  prisma.user.findUniqueOrThrow({
    where: { id },
    select: {
      archiveAsScreenshot: true,
      archiveAsMonolith: true,
      archiveAsPDF: true,
      archiveAsReadable: true,
      archiveAsWaybackMachine: true,
      hideCookieBannersAndAds: true,
    },
  });

// What the settings page sends when it saves one section
const save = (
  { user, key }: Awaited<ReturnType<typeof createUser>>,
  settings: Record<string, unknown>,
  id = user.id
) =>
  call({
    method: "PUT",
    id,
    key,
    body: {
      id: user.id,
      username: user.username,
      email: user.email,
      ...settings,
    },
  });

beforeAll(async () => {
  await import("dotenv/config");
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL must be set to run these tests.");
  }

  vi.stubEnv("NEXTAUTH_SECRET", "archive-settings-integration-secret");
  vi.stubEnv("NEXTAUTH_URL", "http://127.0.0.1:3000/api/v1/auth");
  vi.stubEnv("STRIPE_SECRET_KEY", "");
  vi.stubEnv("NEXT_PUBLIC_DEMO", "false");
  vi.stubEnv("EMAIL_FROM", "");
  vi.stubEnv("EMAIL_SERVER", "");
  // No test user is the server admin
  vi.stubEnv("NEXT_PUBLIC_ADMIN", "2147483647");

  prisma = (await import("@linkwarden/prisma")).prisma;
  userRoute = (await import("@/pages/api/v1/users/[id]")).default;
  publicUserRoute = (await import("@/pages/api/v1/public/users/[id]")).default;
  postToken = (await import("./controllers/tokens/postToken")).default;
});

afterAll(async () => {
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  vi.unstubAllEnvs();
});

describe("archive settings through PUT /api/v1/users/:id", () => {
  it("saves the settings a user sends for themselves", async () => {
    const alice = await createUser();

    const res = await save(alice, {
      archiveAsPDF: false,
      archiveAsWaybackMachine: true,
    });

    expect(res.status).toBe(200);
    expect(await archiveSettingsOf(alice.user.id)).toMatchObject({
      archiveAsPDF: false,
      archiveAsWaybackMachine: true,
    });
  });

  it("doesn't let a user change another user's settings", async () => {
    const alice = await createUser();
    const mallory = await createUser();
    const before = await archiveSettingsOf(alice.user.id);

    const res = await save(
      mallory,
      {
        archiveAsPDF: false,
        archiveAsWaybackMachine: true,
        hideCookieBannersAndAds: false,
      },
      alice.user.id
    );

    expect(res.status).toBe(401);
    expect(await archiveSettingsOf(alice.user.id)).toEqual(before);
  });

  it("doesn't change anything without a valid key", async () => {
    const alice = await createUser();
    const before = await archiveSettingsOf(alice.user.id);

    const res = await call({
      method: "PUT",
      id: alice.user.id,
      key: "not-a-real-key",
      body: {
        username: alice.user.username,
        archiveAsPDF: false,
        hideCookieBannersAndAds: false,
      },
    });

    expect(res.status).toBe(401);
    expect(await archiveSettingsOf(alice.user.id)).toEqual(before);
  });

  it("keeps the settings a request leaves out", async () => {
    const alice = await createUser();
    await save(alice, { archiveAsPDF: false, archiveAsWaybackMachine: true });

    // The settings page saves link settings on their own
    const res = await save(alice, { preventDuplicateLinks: true });

    expect(res.status).toBe(200);
    expect(await archiveSettingsOf(alice.user.id)).toMatchObject({
      archiveAsPDF: false,
      archiveAsWaybackMachine: true,
    });
  });

  it.each(
    ["archiveAsPDF", "hideCookieBannersAndAds"].flatMap((setting) =>
      ["false", "yes", 1, null, {}].map((value) => [setting, value] as const)
    )
  )("refuses %s: %j, since it's true or false", async (setting, value) => {
    const alice = await createUser();
    const before = await archiveSettingsOf(alice.user.id);

    const res = await save(alice, { [setting]: value });

    expect(res.status).toBe(400);
    expect(await archiveSettingsOf(alice.user.id)).toEqual(before);
  });
});

describe("Hide cookies and ads", () => {
  it("is on for a new account", async () => {
    const alice = await createUser();

    const res = await call({ id: alice.user.id, key: alice.key });

    expect(res.status).toBe(200);
    expect(res.body.response.hideCookieBannersAndAds).toBe(true);
  });

  it("can be turned off and on again", async () => {
    const alice = await createUser();

    expect((await save(alice, { hideCookieBannersAndAds: false })).status).toBe(
      200
    );
    expect(
      (await call({ id: alice.user.id, key: alice.key })).body.response
        .hideCookieBannersAndAds
    ).toBe(false);

    expect((await save(alice, { hideCookieBannersAndAds: true })).status).toBe(
      200
    );
    expect(
      (await archiveSettingsOf(alice.user.id)).hideCookieBannersAndAds
    ).toBe(true);
  });

  it("stays off when other settings are saved", async () => {
    const alice = await createUser();
    await save(alice, { hideCookieBannersAndAds: false });

    await save(alice, { preventDuplicateLinks: true });
    await save(alice, { archiveAsPDF: false });

    expect(
      (await archiveSettingsOf(alice.user.id)).hideCookieBannersAndAds
    ).toBe(false);
  });

  it("isn't shown to other people", async () => {
    const alice = await createUser();
    const mallory = await createUser();
    await save(alice, { hideCookieBannersAndAds: false });

    const asOtherUser = await call({ id: alice.user.id, key: mallory.key });
    const profile = await call(
      { id: alice.user.username!, key: mallory.key },
      publicUserRoute
    );

    expect(asOtherUser.status).toBe(401);
    expect(JSON.stringify(asOtherUser.body)).not.toContain(
      "hideCookieBannersAndAds"
    );
    expect(profile.status).toBe(200);
    expect(profile.body.response).not.toHaveProperty("hideCookieBannersAndAds");
  });
});
