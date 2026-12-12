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

// Saves through PUT /api/v1/users/:id that get refused partway, and invited
// team members, against a real database (DATABASE_URL). Email is on, as on
// Cloud, so changing the email asks for the password.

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
let sendChangeEmailVerificationRequest: typeof import("@/lib/api/sendChangeEmailVerificationRequest").default;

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

// A user with a password and an avatar
const createUser = async (label: string) => {
  const username = uniqueName(label);
  const created = await prisma.user.create({
    data: {
      username,
      email: `${username}@lab.test`,
      emailVerified: new Date(),
      name: label,
      password: bcrypt.hashSync(PASSWORD, 4),
    },
  });
  createdUserIds.push(created.id);

  return prisma.user.update({
    where: { id: created.id },
    data: { image: `uploads/avatar/${created.id}.jpg` },
  });
};

// Someone a subscriber invited to their team, who hasn't signed in to set a
// name and password yet
const createInvitedMember = async () => {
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
  return invited;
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

const basePayload = (user: {
  id: number;
  username: string | null;
  email: string | null;
}) => ({ id: user.id, username: user.username, email: user.email });

describe.skipIf(!process.env.DATABASE_URL)(
  "edge cases of saving the user settings, with a real database",
  () => {
    beforeAll(async () => {
      // Read when the routes load
      vi.stubEnv("EMAIL_FROM", "linkwarden@example.com");
      vi.stubEnv("EMAIL_SERVER", "smtp://127.0.0.1:1");
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      vi.stubEnv("NEXT_PUBLIC_DEMO", "false");
      vi.stubEnv("NEXTAUTH_SECRET", "update-user-edge-cases");
      // Nobody is the server admin unless a test makes them one, not even
      // the user who got id 1 in this database
      vi.stubEnv("NEXT_PUBLIC_ADMIN", "0");

      prisma = (await import("@linkwarden/prisma")).prisma;
      userRoute = (await import("@/pages/api/v1/users/[id]")).default;
      meRoute = (await import("@/pages/api/v1/users/me")).default;
      createSession = (await import("./controllers/session/createSession"))
        .default;
      filesystem = await import("@linkwarden/filesystem");
      sendChangeEmailVerificationRequest = (
        await import("@/lib/api/sendChangeEmailVerificationRequest")
      ).default;
    });

    beforeEach(() => {
      vi.mocked(filesystem.createFile).mockClear();
      vi.mocked(filesystem.removeFile).mockClear();
      vi.mocked(sendChangeEmailVerificationRequest).mockClear();
    });

    afterAll(async () => {
      if (!prisma) return;

      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      await prisma.$disconnect();
      vi.unstubAllEnvs();
    });

    describe("a refused save leaves the avatar file alone", () => {
      it.each([
        [
          "a wrong old password",
          { newPassword: NEW_PASSWORD, oldPassword: "Wrong-password" },
          400,
          "Old password is incorrect.",
        ],
        [
          "a new password without the old one",
          { newPassword: NEW_PASSWORD },
          400,
          "Please fill out all the fields.",
        ],
        [
          "the same password twice",
          { newPassword: PASSWORD, oldPassword: PASSWORD },
          400,
          "New password must be different from the old password.",
        ],
      ])("for %s", async (_case, passwords, status, message) => {
        for (const image of [JPEG, ""]) {
          const user = await createUser("refused-password");

          const result = await putUser(user, user.id, {
            ...basePayload(user),
            image,
            ...passwords,
          });

          expect(result).toMatchObject({
            status,
            body: { response: message },
          });
          expect((await stored(user.id)).image).toBe(
            `uploads/avatar/${user.id}.jpg`
          );
        }

        expect(filesystem.createFile).not.toHaveBeenCalled();
        expect(filesystem.removeFile).not.toHaveBeenCalled();
      });

      it.each([
        ["without the password", {}, "Invalid password."],
        [
          "with a wrong password",
          { password: "Wrong-password" },
          "Password is incorrect.",
        ],
      ])("for an email change %s", async (_case, password, message) => {
        for (const image of [JPEG, ""]) {
          const user = await createUser("refused-email");

          const result = await putUser(user, user.id, {
            ...basePayload(user),
            email: `new-${user.email}`,
            image,
            ...password,
          });

          expect(result).toMatchObject({
            status: 400,
            body: { response: message },
          });
          expect(await stored(user.id)).toMatchObject({
            email: user.email,
            image: `uploads/avatar/${user.id}.jpg`,
          });
        }

        expect(filesystem.createFile).not.toHaveBeenCalled();
        expect(filesystem.removeFile).not.toHaveBeenCalled();
        expect(sendChangeEmailVerificationRequest).not.toHaveBeenCalled();
      });

      it("for a username someone else has", async () => {
        const other = await createUser("taken");
        const user = await createUser("wants-taken");

        for (const image of [JPEG, ""]) {
          const result = await putUser(user, user.id, {
            ...basePayload(user),
            username: other.username,
            image,
          });

          expect(result).toMatchObject({
            status: 400,
            body: { response: "Username is taken." },
          });
        }

        expect(filesystem.createFile).not.toHaveBeenCalled();
        expect(filesystem.removeFile).not.toHaveBeenCalled();
      });

      it("for a username the schema refuses", async () => {
        const user = await createUser("bad-username");

        const result = await putUser(user, user.id, {
          ...basePayload(user),
          username: "Not Valid",
          image: "",
        });

        expect(result.status).toBe(400);
        expect(filesystem.removeFile).not.toHaveBeenCalled();
      });
    });

    describe("an accepted save still changes the avatar file", () => {
      it("writes a new avatar together with a password change", async () => {
        const user = await createUser("accepted-upload");

        const result = await putUser(user, user.id, {
          ...basePayload(user),
          image: JPEG,
          newPassword: NEW_PASSWORD,
          oldPassword: PASSWORD,
        });

        expect(result.status).toBe(200);
        expect(filesystem.createFile).toHaveBeenCalledTimes(1);
        expect(filesystem.createFile).toHaveBeenCalledWith({
          filePath: `uploads/avatar/${user.id}.jpg`,
          data: JPEG.replace(/^data:image\/jpeg;base64,/, ""),
          isBase64: true,
        });
        const after = await stored(user.id);
        expect(after.image).toBe(`uploads/avatar/${user.id}.jpg`);
        expect(bcrypt.compareSync(NEW_PASSWORD, after.password!)).toBe(true);
      });

      it("removes the avatar together with an email change", async () => {
        const user = await createUser("accepted-remove");

        const result = await putUser(user, user.id, {
          ...basePayload(user),
          email: `new-${user.email}`,
          password: PASSWORD,
          image: "",
        });

        expect(result.status).toBe(200);
        expect(filesystem.removeFile).toHaveBeenCalledWith({
          filePath: `uploads/avatar/${user.id}.jpg`,
        });
        expect((await stored(user.id)).image).toBe("");
        expect(sendChangeEmailVerificationRequest).toHaveBeenCalledTimes(1);
      });

      it("keeps the avatar file when the save leaves the avatar out", async () => {
        const user = await createUser("accepted-untouched");

        const result = await putUser(user, user.id, {
          ...basePayload(user),
          name: "Renamed",
        });

        expect(result.status).toBe(200);
        expect(filesystem.createFile).not.toHaveBeenCalled();
        expect(filesystem.removeFile).not.toHaveBeenCalled();
      });
    });

    describe("invited team members", () => {
      it("don't get a password from a save that sends none, so signing up later still sets theirs", async () => {
        const invited = await createInvitedMember();

        const save = await putUser(invited, invited.id, {
          ...basePayload(invited),
          linksRouteTo: "DETAILS",
        });

        expect(save.status).toBe(200);
        expect(save.body.response.hasPassword).toBe(false);
        expect(await stored(invited.id)).toMatchObject({
          password: null,
          linksRouteTo: "DETAILS",
        });

        // What the onboarding page sends
        const account = await loadAccount(invited);
        const onboarding = await putUser(invited, invited.id, {
          ...account,
          name: "Invited",
          password: NEW_PASSWORD,
        });

        expect(onboarding.status).toBe(200);
        const after = await stored(invited.id);
        expect(after.name).toBe("Invited");
        expect(bcrypt.compareSync(NEW_PASSWORD, after.password!)).toBe(true);
      });

      it("set their name and password in one save", async () => {
        const invited = await createInvitedMember();
        const account = await loadAccount(invited);

        const onboarding = await putUser(invited, invited.id, {
          ...account,
          name: "Invited",
          password: NEW_PASSWORD,
        });

        expect(onboarding.status).toBe(200);
        expect(onboarding.body.response.hasPassword).toBe(true);
        const after = await stored(invited.id);
        expect(after).toMatchObject({
          name: "Invited",
          passwordRetries: 0,
          passwordRetryAt: null,
        });
        expect(bcrypt.compareSync(NEW_PASSWORD, after.password!)).toBe(true);
      });

      it("can't set a password shorter than 8 characters", async () => {
        const invited = await createInvitedMember();

        const result = await putUser(invited, invited.id, {
          ...basePayload(invited),
          name: "Invited",
          password: "short",
        });

        expect(result.status).toBe(400);
        expect((await stored(invited.id)).password).toBeNull();
      });
    });

    describe("the password field of anyone else", () => {
      it("never replaces the password of a member who already set one", async () => {
        const user = await createUser("member");

        const result = await putUser(user, user.id, {
          ...basePayload(user),
          name: "Renamed",
          password: NEW_PASSWORD,
        });

        expect(result.status).toBe(200);
        const after = await stored(user.id);
        expect(bcrypt.compareSync(PASSWORD, after.password!)).toBe(true);
      });

      it("never gives a password to someone who signs in without one and wasn't invited", async () => {
        const username = uniqueName("sso");
        const user = await prisma.user.create({
          data: {
            username,
            email: `${username}@lab.test`,
            emailVerified: new Date(),
          },
        });
        createdUserIds.push(user.id);

        const result = await putUser(user, user.id, {
          ...basePayload(user),
          name: "Single sign-on",
          password: NEW_PASSWORD,
        });

        expect(result.status).toBe(200);
        expect((await stored(user.id)).password).toBeNull();
      });
    });

    describe("the server admin", () => {
      const asAdmin = async <T>(
        admin: { id: number },
        run: () => Promise<T>
      ) => {
        vi.stubEnv("NEXT_PUBLIC_ADMIN", String(admin.id));
        try {
          return await run();
        } finally {
          vi.stubEnv("NEXT_PUBLIC_ADMIN", "0");
        }
      };

      const getUser = async (as: { id: number }, targetId: number) =>
        call(userRoute, {
          method: "GET",
          query: { id: String(targetId) },
          headers: await bearer(as.id),
        });

      it("can't change another user's account, whatever username it sends", async () => {
        const admin = await createUser("admin");
        const target = await createUser("target");

        for (const username of [target.username, admin.username]) {
          const result = await asAdmin(admin, () =>
            putUser(admin, target.id, {
              id: target.id,
              username,
              email: username === admin.username ? admin.email : target.email,
              name: "Set by the admin",
              locale: "fr",
              image: "",
            })
          );

          expect(result).toMatchObject({
            status: 401,
            body: { response: "Permission denied." },
          });
        }

        for (const user of [admin, target])
          expect(await stored(user.id)).toMatchObject({
            name: user.name,
            locale: "en",
            image: `uploads/avatar/${user.id}.jpg`,
          });
        expect(filesystem.removeFile).not.toHaveBeenCalled();
      });

      it("can't read another user's account", async () => {
        const admin = await createUser("admin-reader");
        const target = await createUser("read-target");

        const result = await asAdmin(admin, () => getUser(admin, target.id));

        expect(result).toMatchObject({
          status: 401,
          body: { response: "Permission denied." },
        });
      });

      it("still reads and changes their own account", async () => {
        const admin = await createUser("admin-self");

        const read = await asAdmin(admin, () => getUser(admin, admin.id));
        expect(read.status).toBe(200);
        expect(read.body.response.id).toBe(admin.id);

        const saved = await asAdmin(admin, () =>
          putUser(admin, admin.id, { ...basePayload(admin), name: "Admin" })
        );
        expect(saved.status).toBe(200);
        expect((await stored(admin.id)).name).toBe("Admin");
      });

      it("still deletes another user", async () => {
        const admin = await createUser("admin-deleter");
        const target = await createUser("delete-target");

        const result = await asAdmin(admin, async () =>
          call(userRoute, {
            method: "DELETE",
            query: { id: String(target.id) },
            headers: await bearer(admin.id),
            body: {},
          })
        );

        expect(result.status).toBe(200);
        expect(
          await prisma.user.findUnique({ where: { id: target.id } })
        ).toBeNull();
        expect(await stored(admin.id)).toBeTruthy();
      });

      it("is still the only one who can delete another user, and nobody else can read one", async () => {
        const user = await createUser("reader");
        const target = await createUser("other-account");

        expect((await getUser(user, target.id)).status).toBe(401);

        const deleted = await call(userRoute, {
          method: "DELETE",
          query: { id: String(target.id) },
          headers: await bearer(user.id),
          body: { password: PASSWORD },
        });
        expect(deleted.status).toBe(401);
        expect(await stored(target.id)).toBeTruthy();
      });
    });
  }
);
