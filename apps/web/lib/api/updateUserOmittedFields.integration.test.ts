import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import bcrypt from "bcrypt";

// Saving one part of the settings through PUT /api/v1/users/:id, against a
// real database (DATABASE_URL). Each settings page sends only some fields, so
// the language and the avatar have to survive saves that leave them out.

// The web app's real list of languages
vi.mock("next-i18next.config", async () => {
  const config: any = await import("@/next-i18next.config");
  return { i18n: (config.default ?? config).i18n };
});

vi.mock("@linkwarden/filesystem", () => ({
  createFile: vi.fn(async () => {}),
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

const PASSWORD = "Corr3ct-horse";
const NEW_PASSWORD = "N3w-battery-staple";
const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2w==";

let prisma: typeof import("@linkwarden/prisma").prisma;
let userRoute: typeof import("@/pages/api/v1/users/[id]").default;
let meRoute: typeof import("@/pages/api/v1/users/me").default;
let createSession: typeof import("./controllers/session/createSession").default;
let filesystem: typeof import("@linkwarden/filesystem");

const createdUserIds: number[] = [];

// Calls a route the way Next.js would and collects the response
const call = async (
  handler: any,
  request: { method: string; query: object; headers: object; body?: object }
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
    send(body: any) {
      state.body = body;
      return res;
    },
    end: () => res,
  };

  await handler({ cookies: {}, ...request }, res);
  return state;
};

const uniqueName = (label: string) =>
  `${label}-${Date.now().toString(36)}${Math.random()
    .toString(36)
    .slice(2, 7)}`;

// A user who picked German and uploaded an avatar earlier
const createUser = async (label: string) => {
  const username = uniqueName(label);
  const created = await prisma.user.create({
    data: {
      username,
      email: `${username}@lab.test`,
      emailVerified: new Date(),
      name: label,
      password: bcrypt.hashSync(PASSWORD, 4),
      locale: "de",
    },
  });
  createdUserIds.push(created.id);

  return prisma.user.update({
    where: { id: created.id },
    data: { image: `uploads/avatar/${created.id}.jpg` },
  });
};

const bearer = async (userId: number) => ({
  authorization: `Bearer ${
    ((await createSession(userId, "Tests")).response as { token: string }).token
  }`,
});

const putUser = async (
  as: { id: number },
  targetId: number,
  body: Record<string, unknown>
) =>
  call(userRoute, {
    method: "PUT",
    query: { id: String(targetId) },
    headers: await bearer(as.id),
    body,
  });

// What GET /api/v1/users/me gives the web app, which caches it as the user
const loadAccount = async (user: { id: number }) => {
  const result = await call(meRoute, {
    method: "GET",
    query: {},
    headers: await bearer(user.id),
  });
  expect(result.status).toBe(200);
  return result.body.response;
};

const stored = (id: number) => prisma.user.findUniqueOrThrow({ where: { id } });

// The fields every save on the preference and password pages starts from
const basePayload = (user: {
  id: number;
  username: string | null;
  email: string | null;
}) => ({ id: user.id, username: user.username, email: user.email });

describe.skipIf(!process.env.DATABASE_URL)(
  "saving part of the user settings, with a real database",
  () => {
    beforeAll(async () => {
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      vi.stubEnv("NEXT_PUBLIC_DEMO", "false");
      vi.stubEnv("EMAIL_FROM", "");
      vi.stubEnv("EMAIL_SERVER", "");
      vi.stubEnv("NEXTAUTH_SECRET", "update-user-omitted-fields");

      prisma = (await import("@linkwarden/prisma")).prisma;
      userRoute = (await import("@/pages/api/v1/users/[id]")).default;
      meRoute = (await import("@/pages/api/v1/users/me")).default;
      createSession = (await import("./controllers/session/createSession"))
        .default;
      filesystem = await import("@linkwarden/filesystem");
    });

    beforeEach(() => {
      vi.mocked(filesystem.createFile).mockClear();
      vi.mocked(filesystem.removeFile).mockClear();
    });

    afterAll(async () => {
      if (!prisma) return;

      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      await prisma.$disconnect();
      vi.unstubAllEnvs();
    });

    describe("saves that leave the language and avatar out", () => {
      it.each([
        [
          "AI settings",
          {
            aiTaggingMethod: "PREDEFINED",
            aiTagExistingLinks: true,
            aiPredefinedTags: ["news"],
          },
        ],
        [
          "archive settings",
          {
            archiveAsScreenshot: false,
            archiveAsMonolith: false,
            archiveAsPDF: true,
            archiveAsReadable: true,
            archiveAsWaybackMachine: true,
          },
        ],
        ["link settings", { preventDuplicateLinks: true, linksRouteTo: "PDF" }],
      ])(
        "the %s section keeps them and saves its own fields",
        async (_section, changes) => {
          const user = await createUser("prefs");

          const result = await putUser(user, user.id, {
            ...basePayload(user),
            ...changes,
          });

          expect(result.status).toBe(200);
          const after = await stored(user.id);
          expect(after).toMatchObject({
            ...changes,
            locale: "de",
            image: `uploads/avatar/${user.id}.jpg`,
            name: "prefs",
          });

          // The web app replaces its cached user with this response
          expect(result.body.response.locale).toBe("de");
          expect(result.body.response.image).toMatch(
            new RegExp(`^uploads/avatar/${user.id}\\.jpg\\?\\d+$`)
          );
          expect(result.body.response).not.toHaveProperty("password");

          expect(filesystem.createFile).not.toHaveBeenCalled();
          expect(filesystem.removeFile).not.toHaveBeenCalled();
        }
      );

      it("the password page keeps them while it changes the password", async () => {
        const user = await createUser("password");

        const result = await putUser(user, user.id, {
          ...basePayload(user),
          newPassword: NEW_PASSWORD,
          oldPassword: PASSWORD,
        });

        expect(result.status).toBe(200);
        const after = await stored(user.id);
        expect(bcrypt.compareSync(NEW_PASSWORD, after.password!)).toBe(true);
        expect(after.locale).toBe("de");
        expect(after.image).toBe(`uploads/avatar/${user.id}.jpg`);
        expect(filesystem.removeFile).not.toHaveBeenCalled();
      });

      it("a refused password change saves none of the other fields", async () => {
        const user = await createUser("refused");

        const result = await putUser(user, user.id, {
          ...basePayload(user),
          newPassword: NEW_PASSWORD,
          oldPassword: "Wrong-password",
          preventDuplicateLinks: true,
        });

        expect(result.status).toBe(400);
        expect(await stored(user.id)).toMatchObject({
          locale: "de",
          image: `uploads/avatar/${user.id}.jpg`,
          preventDuplicateLinks: false,
        });
      });

      it("a user without an avatar or a picked language keeps the defaults", async () => {
        const username = uniqueName("plain");
        const user = await prisma.user.create({
          data: {
            username,
            email: `${username}@lab.test`,
            password: bcrypt.hashSync(PASSWORD, 4),
          },
        });
        createdUserIds.push(user.id);

        const result = await putUser(user, user.id, {
          ...basePayload(user),
          linksRouteTo: "DETAILS",
        });

        expect(result.status).toBe(200);
        expect(await stored(user.id)).toMatchObject({
          locale: "en",
          image: null,
          linksRouteTo: "DETAILS",
        });
        expect(result.body.response.image).toBe("");
      });

      it("an avatar kept as a web address stays as it is", async () => {
        const user = await createUser("remote-avatar");
        await prisma.user.update({
          where: { id: user.id },
          data: { image: "https://example.com/avatar.png" },
        });

        const result = await putUser(user, user.id, {
          ...basePayload(user),
          preventDuplicateLinks: true,
        });

        expect(result.status).toBe(200);
        expect((await stored(user.id)).image).toBe(
          "https://example.com/avatar.png"
        );
      });

      it("another user can't change them through the same route", async () => {
        const owner = await createUser("owner");
        const other = await createUser("other");

        const result = await putUser(other, owner.id, {
          ...basePayload(owner),
          locale: "fr",
          image: "",
        });

        expect(result.status).toBe(401);
        expect(await stored(owner.id)).toMatchObject({
          locale: "de",
          image: `uploads/avatar/${owner.id}.jpg`,
        });
        expect(filesystem.removeFile).not.toHaveBeenCalled();
      });
    });

    describe("saves that send the whole account back", () => {
      // The dashboard layout and the collection order do this with the
      // cached user, which is how GET /api/v1/users/me returned it
      it("keeps the language and avatar it was loaded with", async () => {
        const user = await createUser("cached");
        const account = await loadAccount(user);

        const result = await putUser(user, user.id, {
          ...account,
          collectionOrder: [3, 1, 3, 2],
        });

        expect(result.status).toBe(200);
        expect(await stored(user.id)).toMatchObject({
          locale: "de",
          image: `uploads/avatar/${user.id}.jpg`,
          collectionOrder: [3, 1, 2],
        });
        expect(filesystem.removeFile).not.toHaveBeenCalled();
      });

      it("keeps the avatar when it comes back from an earlier save with a cache buster", async () => {
        const user = await createUser("buster");
        const first = await putUser(user, user.id, {
          ...basePayload(user),
          preventDuplicateLinks: true,
        });

        const result = await putUser(user, user.id, {
          ...first.body.response,
          preventDuplicateLinks: false,
        });

        expect(result.status).toBe(200);
        expect((await stored(user.id)).image).toBe(
          `uploads/avatar/${user.id}.jpg`
        );
      });
    });

    describe("the account page still changes them on purpose", () => {
      const accountBody = (
        user: Awaited<ReturnType<typeof createUser>>,
        changes: Record<string, unknown>
      ) => ({
        ...basePayload(user),
        name: user.name,
        locale: user.locale,
        image: user.image,
        ...changes,
      });

      it("picks another language", async () => {
        const user = await createUser("language");

        const result = await putUser(
          user,
          user.id,
          accountBody(user, { locale: "fr" })
        );

        expect(result.status).toBe(200);
        expect(await stored(user.id)).toMatchObject({
          locale: "fr",
          image: `uploads/avatar/${user.id}.jpg`,
        });
        expect(result.body.response.locale).toBe("fr");
      });

      it.each([
        ["an unknown language", "xx"],
        ["an empty language", ""],
      ])("falls back to English for %s", async (_case, locale) => {
        const user = await createUser("fallback");

        const result = await putUser(
          user,
          user.id,
          accountBody(user, { locale })
        );

        expect(result.status).toBe(200);
        expect((await stored(user.id)).locale).toBe("en");
      });

      it("refuses a language longer than the schema allows", async () => {
        const user = await createUser("long-locale");

        const result = await putUser(
          user,
          user.id,
          accountBody(user, { locale: "x".repeat(21) })
        );

        expect(result.status).toBe(400);
        expect((await stored(user.id)).locale).toBe("de");
      });

      it("removes the avatar", async () => {
        const user = await createUser("remove");

        const result = await putUser(
          user,
          user.id,
          accountBody(user, { image: "" })
        );

        expect(result.status).toBe(200);
        expect(await stored(user.id)).toMatchObject({
          image: "",
          locale: "de",
        });
        expect(filesystem.removeFile).toHaveBeenCalledWith({
          filePath: `uploads/avatar/${user.id}.jpg`,
        });
        expect(result.body.response.image).toBe("");
      });

      it("uploads a new avatar", async () => {
        const user = await createUser("upload");
        await prisma.user.update({
          where: { id: user.id },
          data: { image: "" },
        });

        const result = await putUser(
          user,
          user.id,
          accountBody(user, { image: JPEG })
        );

        expect(result.status).toBe(200);
        expect((await stored(user.id)).image).toBe(
          `uploads/avatar/${user.id}.jpg`
        );
        expect(filesystem.createFile).toHaveBeenCalledWith({
          filePath: `uploads/avatar/${user.id}.jpg`,
          data: JPEG.replace(/^data:image\/jpeg;base64,/, ""),
          isBase64: true,
        });
      });

      it("refuses an avatar over 1.5 MB and keeps the old one", async () => {
        const user = await createUser("too-big");

        const result = await putUser(
          user,
          user.id,
          accountBody(user, { image: JPEG + "A".repeat(1572864) })
        );

        expect(result.status).toBe(400);
        expect((await stored(user.id)).image).toBe(
          `uploads/avatar/${user.id}.jpg`
        );
        expect(filesystem.createFile).not.toHaveBeenCalled();
      });
    });
  }
);
